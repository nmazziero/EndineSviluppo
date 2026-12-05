import React, { useState, useEffect, useRef } from "react";
import { kvGet, kvSet } from "./supabaseClient";

// ---------------------------------------------------------------
// DDT — caricamento dei documenti di trasporto dei fornitori (PDF),
// lettura automatica gratuita nel browser (pdf.js per i PDF digitali,
// Tesseract OCR per le scansioni), verifica manuale, riepiloghi ed
// export Excel. Salvato a parte: NON modifica i costi dei progetti.
// ---------------------------------------------------------------

const DDT_KEY = "gruppo-endine:ddt";
const PROJECTS_KEY = "gruppo-endine:projects"; // solo lettura, per l'elenco dei progetti
const PDFJS_URL = "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.min.mjs";
const PDFJS_WORKER = "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.worker.min.mjs";
const TESSERACT_URL = "https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js";
const NO_PROJECT = "__none";

const defaults = () => ({ ddts: [], fornitori: {}, settings: { mieiPiva: "14445640965" } });
const normalizeData = (v) => {
  const d = v && typeof v === "object" ? v : {};
  return {
    ddts: Array.isArray(d.ddts) ? d.ddts : [],
    fornitori: d.fornitori && typeof d.fornitori === "object" ? d.fornitori : {},
    settings: { ...defaults().settings, ...(d.settings || {}) },
  };
};
const rid = () => Math.random().toString(36).slice(2, 10);

// ---------- numeri, date, testo ----------
export function parseNum(s) {
  if (s === null || s === undefined) return NaN;
  if (typeof s === "number") return s;
  let t = String(s).trim().replace(/[€\s]/g, "");
  if (!t || !/\d/.test(t)) return NaN;
  if (t.includes(",")) t = t.replace(/\./g, "").replace(",", ".");
  else if (/^-?\d{1,3}(\.\d{3})+$/.test(t)) t = t.replace(/\./g, "");
  const n = Number(t);
  return Number.isFinite(n) ? n : NaN;
}
const isNumTok = (s) => /^-?[\d.,]+$/.test(s) && /\d/.test(s) && Number.isFinite(parseNum(s));
export function parseDate(s) {
  const m = String(s || "").match(/(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})/);
  if (!m) return "";
  const d = Number(m[1]);
  const mo = Number(m[2]);
  let y = Number(m[3]);
  if (y < 100) y += 2000;
  if (d < 1 || d > 31 || mo < 1 || mo > 12 || y < 2000 || y > 2100) return "";
  return `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}
// sconto: "10" oppure "10+5" (sconti in cascata) → fattore di prezzo netto
export function scontoFactor(s) {
  const parts = String(s ?? "").split("+").map((p) => parseNum(p)).filter((n) => Number.isFinite(n) && n > 0 && n < 100);
  return parts.reduce((f, p) => f * (1 - p / 100), 1);
}
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const r4 = (n) => Math.round((Number(n) || 0) * 10000) / 10000;
const fmtDate = (iso) => (iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : "—");
const MESI = ["Gennaio", "Febbraio", "Marzo", "Aprile", "Maggio", "Giugno", "Luglio", "Agosto", "Settembre", "Ottobre", "Novembre", "Dicembre"];
const monthLabel = (ym) => `${MESI[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}`;
const normTxt = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9àèéìòù]+/g, " ").trim();
const eur2 = (n) =>
  new Intl.NumberFormat("it-IT", { style: "currency", currency: "EUR", minimumFractionDigits: 2, maximumFractionDigits: 2, useGrouping: "always" }).format(Number.isFinite(n) ? n : 0);
const eurU = (n) =>
  new Intl.NumberFormat("it-IT", { style: "currency", currency: "EUR", minimumFractionDigits: 2, maximumFractionDigits: 4, useGrouping: "always" }).format(Number.isFinite(n) ? n : 0);
const qtyFmt = (n) => new Intl.NumberFormat("it-IT", { maximumFractionDigits: 3, useGrouping: "always" }).format(Number.isFinite(n) ? n : 0);

// importo di una riga (al netto dello sconto, IVA esclusa)
export const netPrice = (r) => (Number(r.prezzo) || 0) * scontoFactor(r.sconto);
export const lineTotal = (r) => r2((Number(r.qty) || 0) * netPrice(r));
const lineIva = (r) => r2(lineTotal(r) * ((Number(r.iva) || 0) / 100));

// ---------- caricamento librerie gratuite dal CDN (nessuna installazione) ----------
let pdfjsPromise = null;
function loadPdfjs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import(/* @vite-ignore */ PDFJS_URL).then((m) => {
      m.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
      return m;
    });
    pdfjsPromise.catch(() => (pdfjsPromise = null));
  }
  return pdfjsPromise;
}
let tessPromise = null;
function loadTesseract() {
  if (window.Tesseract) return Promise.resolve(window.Tesseract);
  if (!tessPromise) {
    tessPromise = new Promise((res, rej) => {
      const s = document.createElement("script");
      s.src = TESSERACT_URL;
      s.onload = () => res(window.Tesseract);
      s.onerror = () => {
        tessPromise = null;
        rej(new Error("tesseract"));
      };
      document.head.appendChild(s);
    });
  }
  return tessPromise;
}

async function sha256(buf) {
  const h = await crypto.subtle.digest("SHA-256", buf);
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Estrae le parole con posizione da ogni pagina. y cresce verso il basso.
// Se una pagina non ha testo (scansione) usa l'OCR.
async function extractPages(buf, onProgress) {
  const pdfjs = await loadPdfjs();
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buf) }).promise;
  const pages = [];
  let ocr = false;
  let worker = null;
  try {
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const vp = page.getViewport({ scale: 1 });
      const tc = await page.getTextContent();
      const items = tc.items
        .filter((i) => i.str && i.str.trim())
        .map((i) => {
          const x0 = i.transform[4];
          const h = Math.abs(i.transform[3]) || i.height || 8;
          return { s: i.str.trim(), x0, x1: x0 + (i.width || i.str.length * h * 0.5), y: vp.height - i.transform[5], h };
        });
      const chars = items.reduce((t, i) => t + i.s.length, 0);
      if (chars >= 40) {
        pages.push({ items, tol: 3 });
        continue;
      }
      // pagina scansionata → OCR
      ocr = true;
      onProgress && onProgress(`OCR pagina ${p}/${doc.numPages}: preparo…`);
      const T = await loadTesseract();
      if (!worker) {
        worker = await T.createWorker("ita", 1, {
          logger: (m) => {
            if (m.status === "recognizing text" && onProgress) onProgress(`OCR pagina ${p}/${doc.numPages}: ${Math.round((m.progress || 0) * 100)}%`);
          },
        });
      }
      const scale = 2.5;
      const v2 = page.getViewport({ scale });
      const canvas = document.createElement("canvas");
      canvas.width = Math.ceil(v2.width);
      canvas.height = Math.ceil(v2.height);
      await page.render({ canvasContext: canvas.getContext("2d"), viewport: v2 }).promise;
      const { data } = await worker.recognize(canvas);
      const words = (data.words || [])
        .filter((w) => w.text && w.text.trim() && (w.confidence ?? 100) > 20)
        .map((w) => ({
          s: w.text.trim(),
          x0: w.bbox.x0 / scale,
          x1: w.bbox.x1 / scale,
          y: (w.bbox.y0 + w.bbox.y1) / 2 / scale,
          h: (w.bbox.y1 - w.bbox.y0) / scale,
        }));
      const hs = words.map((w) => w.h).sort((a, b) => a - b);
      const medH = hs.length ? hs[Math.floor(hs.length / 2)] : 8;
      pages.push({ items: mergeWords(words), tol: Math.max(2, medH * 0.6) });
    }
  } finally {
    if (worker) await worker.terminate().catch(() => {});
  }
  return { pages, ocr };
}

// l'OCR restituisce parole singole: unisce quelle vicine sulla stessa riga in "frasi"
function mergeWords(words) {
  const lines = groupLines(words, 4);
  const out = [];
  lines.forEach((l) => {
    let cur = null;
    l.items.forEach((w) => {
      const gap = cur ? w.x0 - cur.x1 : 99;
      if (cur && gap < Math.max(4, w.h * 0.9)) {
        cur.s += " " + w.s;
        cur.x1 = w.x1;
      } else {
        if (cur) out.push(cur);
        cur = { ...w };
      }
    });
    if (cur) out.push(cur);
  });
  return out;
}

export function groupLines(items, tol) {
  const sorted = [...items].sort((a, b) => a.y - b.y || a.x0 - b.x0);
  const lines = [];
  sorted.forEach((it) => {
    const l = lines.find((x) => Math.abs(x.y - it.y) <= tol);
    if (l) l.items.push(it);
    else lines.push({ y: it.y, items: [it] });
  });
  lines.forEach((l) => {
    l.items.sort((a, b) => a.x0 - b.x0);
    l.text = l.items.map((i) => i.s).join(" ");
  });
  return lines.sort((a, b) => a.y - b.y);
}

// ---------- interpretazione del DDT ----------
const COLS = [
  ["sconto", /^(sc\.?\s*%?|sconto|sc\s*%|%\s*sc\.?|sconti)$/i],
  ["iva", /^(iva|c\.?\s*iva|aliq\.?(\s*iva)?|cod\.?\s*iva|%\s*iva)$/i],
  ["importo", /^(importo|totale|valore|imponibile|importo\s*netto|tot\.?)$/i],
  ["prezzo", /prezzo|^pr\.?\s*(unit\.?|netto)?$|unitario|^prz/i],
  ["qty", /quant|^q\.?\s*t[aà]\.?$|^qt\.?$|^q\.t\.$/i],
  ["um", /^(u\.?\s*m\.?|um|u\.?\s*mis\.?|unit[aà]\s*mis\.?)$/i],
  ["descrizione", /descri/i],
  ["codice", /^(cod\.?|codice|articolo|cod\.?\s*art\.?|codice\s*articolo|art\.?)$/i],
];
const FOOTER = /trasporto a cura|causale( del)? trasporto|aspetto esteriore|totale (merce|documento|imponibile|ddt)|firma (del )?(vettore|destinatario|conducente)|n[°.]?\s*colli|peso lordo|annotazioni finali|^segue/i;
const UM_SET = new Set(["PZ", "N", "NR", "NUM", "MQ", "MC", "ML", "M", "MT", "M2", "M3", "KG", "LT", "L", "SAC", "SC", "CF", "CONF", "RT", "ROT", "BANC", "PAL", "T", "TON", "Q", "QL", "H", "ORE", "CAD", "PA", "PAC", "CT", "BT", "SET", "KIT", "LT."]);
const COMPANY = /\b(s\.?\s?r\.?\s?l\.?s?|s\.?\s?n\.?\s?c\.?|s\.?\s?p\.?\s?a\.?|s\.?\s?a\.?\s?s\.?|s\.?\s?c\.?\s?a\.?\s?r\.?\s?l\.?|soc\.?\s?coop\.?|& c\.?|di [a-z]+ [a-z]+ & c)\b/i;

function classifyHeader(s) {
  const t = s.trim();
  for (const [k, re] of COLS) if (re.test(t)) return k;
  return null;
}

function findHeader(lines) {
  for (let i = 0; i < lines.length; i++) {
    const kinds = new Set();
    lines[i].items.forEach((it) => {
      // un'intestazione può essere unita in un solo pezzo ("Codice Articolo Descrizione"): prova anche le singole parole
      const k = classifyHeader(it.s);
      if (k) kinds.add(k);
    });
    if (kinds.has("descrizione") && (kinds.has("qty") || kinds.has("um"))) return i;
  }
  return -1;
}

function buildCols(line) {
  const cols = [];
  line.items.forEach((it) => {
    const k = classifyHeader(it.s);
    if (!k) return;
    const last = cols[cols.length - 1];
    if (last && last.k === k) last.x1 = it.x1;
    else cols.push({ k, x0: it.x0, x1: it.x1 });
  });
  cols.forEach((c) => (c.cx = (c.x0 + c.x1) / 2));
  return cols;
}

function colFor(it, cols) {
  let best = null;
  let bd = Infinity;
  const cx = (it.x0 + it.x1) / 2;
  cols.forEach((c) => {
    const d = Math.min(Math.abs(cx - c.cx), Math.abs(it.x0 - c.x0), Math.abs(it.x1 - c.x1));
    if (d < bd) {
      bd = d;
      best = c.k;
    }
  });
  return best;
}

function mkRow(f) {
  let qty = parseNum(f.qty);
  let prezzo = parseNum(f.prezzo);
  const importo = parseNum(f.importo);
  if (!Number.isFinite(prezzo) && Number.isFinite(importo) && qty > 0) prezzo = importo / qty;
  let iva = parseNum(String(f.iva || "").replace(/[^\d,.]/g, ""));
  if (!Number.isFinite(iva) || iva < 0 || iva > 30) iva = 22;
  const sconto = String(f.sconto || "").replace(/[^\d,.+]/g, "");
  return {
    id: rid(),
    codice: String(f.codice || "").trim(),
    descrizione: String(f.descrizione || "").trim(),
    um: String(f.um || "").trim().toUpperCase(),
    qty: Number.isFinite(qty) ? qty : 0,
    prezzo: Number.isFinite(prezzo) ? r4(prezzo) : 0,
    sconto,
    iva,
  };
}

function rowsByColumns(lines, hIdx) {
  const cols = buildCols(lines[hIdx]);
  const rows = [];
  for (let i = hIdx + 1; i < lines.length; i++) {
    const l = lines[i];
    if (FOOTER.test(l.text)) break;
    if (findHeader([l]) === 0) continue; // intestazione ripetuta
    const f = {};
    l.items.forEach((it) => {
      const k = colFor(it, cols);
      if (k) f[k] = f[k] ? `${f[k]} ${it.s}` : it.s;
    });
    // quantità letta nella colonna sbagliata (es. "PZ 25,000" in un solo pezzo)
    if (f.um && !f.qty) {
      const m = f.um.match(/^(\S+)\s+([\d.,]+)$/);
      if (m) {
        f.um = m[1];
        f.qty = m[2];
      }
    }
    const qty = parseNum(f.qty);
    if (Number.isFinite(qty) && qty !== 0 && (f.descrizione || f.codice)) {
      rows.push(mkRow(f));
    } else if (f.descrizione && rows.length && !f.prezzo && !f.qty && !f.importo) {
      // descrizione che continua sulla riga sotto
      rows[rows.length - 1].descrizione += " " + f.descrizione.trim();
    }
  }
  return rows;
}

// senza intestazione riconoscibile: cerca righe "… UM quantità prezzo [sconto] [iva]"
function rowsByTokens(lines) {
  const rows = [];
  lines.forEach((l) => {
    if (FOOTER.test(l.text)) return;
    const t = l.text.split(/\s+/);
    // tra le possibili unità di misura sceglie quella seguita da più numeri (es. "sac. kg 25 N. 8,000 3,29 22" → N.)
    let bestI = -1;
    let bestNums = [];
    for (let i = 1; i < t.length - 1; i++) {
      const um = t[i].toUpperCase().replace(/\.$/, "");
      if (!UM_SET.has(um) || !isNumTok(t[i + 1])) continue;
      const nums = [];
      for (let j = i + 1; j < t.length && isNumTok(t[j]); j++) nums.push(t[j]);
      if (nums.length >= bestNums.length) {
        bestI = i;
        bestNums = nums;
      }
    }
    if (bestI > 0) {
      const i = bestI;
      const nums = bestNums;
      let start = 0;
      const looksCode = /^[A-Z0-9][A-Z0-9.\-/_]{2,}$/.test(t[0]) && !/^[A-Z]{1,3}$/.test(t[0]);
      if (looksCode && i > 1) start = 1;
      const f = { codice: start ? t[0] : "", descrizione: t.slice(start, i).join(" "), um: t[i], qty: nums[0], prezzo: nums[1] };
      const rest = nums.slice(2).map(parseNum);
      const ivaIdx = rest.map((n, k) => ([4, 5, 10, 22].includes(n) ? k : -1)).filter((k) => k >= 0).pop();
      if (ivaIdx !== undefined) {
        f.iva = String(rest[ivaIdx]);
        if (ivaIdx > 0 && rest[0] < 100) f.sconto = String(rest[0]).replace(".", ",");
      }
      if (f.descrizione) rows.push(mkRow(f));
    }
  });
  return rows;
}

// valore scritto sotto un'etichetta (es. "Numero documento" → "4079")
function valueBelow(lines, re, test) {
  for (let i = 0; i < lines.length; i++) {
    for (const lab of lines[i].items) {
      if (!re.test(lab.s.trim())) continue;
      for (let j = i + 1; j < Math.min(lines.length, i + 4); j++) {
        if (lines[j].y - lines[i].y > 40) break;
        const hit = lines[j].items.find((it) => it.x1 >= lab.x0 - 12 && it.x0 <= lab.x1 + 12 && test(it.s));
        if (hit) return hit.s.trim();
      }
      // oppure sulla stessa riga, subito a destra
      const right = lines[i].items.find((it) => it.x0 > lab.x1 - 1 && it.x0 - lab.x1 < 60 && test(it.s));
      if (right) return right.s.trim();
    }
  }
  return "";
}

export function parseDdt(pages, settings) {
  const own = String(settings?.mieiPiva || "")
    .split(/[^\d]+/)
    .filter((x) => x.length === 11);
  const allLines = [];
  const rows = [];
  pages.forEach((pg) => {
    const lines = groupLines(pg.items, pg.tol);
    allLines.push(...lines);
    const h = findHeader(lines);
    rows.push(...(h >= 0 ? rowsByColumns(lines, h) : rowsByTokens(lines)));
  });
  const first = pages.length ? groupLines(pages[0].items, pages[0].tol) : [];
  const fullText = allLines.map((l) => l.text).join("\n");

  // P.IVA del fornitore: 11 cifre, esclusa la nostra; meglio se sulla riga c'è "P.IVA"
  const cands = [];
  first.forEach((l) => {
    (l.text.match(/(?:IT\s?)?\b\d{11}\b/g) || []).forEach((m) => {
      const v = m.replace(/\D/g, "");
      if (own.includes(v)) return;
      const kw = /p\.?\s?iva|partita iva|c\.?\s?f\.?|cod\.?\s?fisc/i.test(l.text) && !/client/i.test(l.text);
      cands.push({ v, kw });
    });
  });
  const piva = (cands.find((c) => c.kw) || cands[0] || {}).v || "";

  // nome del fornitore: primo testo con forma societaria che non sia una nostra società
  let fornitore = "";
  for (const l of first) {
    const it = l.items.find((x) => COMPANY.test(x.s) && !/endine/i.test(x.s) && !/spett/i.test(x.s) && x.s.length < 90);
    if (it) {
      fornitore = it.s.trim();
      break;
    }
  }

  // numero e data
  let numero = valueBelow(first, /^(numero|n[r°.]?)\s*(documento|doc\.?|d\.?d\.?t\.?|bolla)$|^numero$|^n\.?\s*ddt$/i, (s) => /\d/.test(s) && !parseDate(s));
  let dataStr = valueBelow(first, /^data(\s+(documento|doc\.?|d\.?d\.?t\.?|bolla))?$/i, (s) => !!parseDate(s));
  let data = parseDate(dataStr);
  if (!numero || !data) {
    const m = fullText.match(/(?:d\.?\s?d\.?\s?t\.?|documento di trasporto|bolla)[^\d\n]{0,25}(\d[\w/-]*)[^\d\n]{0,12}(\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4})/i);
    if (m) {
      if (!numero) numero = m[1];
      if (!data) data = parseDate(m[2]);
    }
  }
  if (!data) data = parseDate(fullText);

  const warnings = [];
  if (!fornitore) warnings.push("Fornitore non riconosciuto: scrivilo (verrà ricordato per la sua P.IVA).");
  if (!numero) warnings.push("Numero DDT non trovato.");
  if (!data) warnings.push("Data DDT non trovata.");
  if (!rows.length) warnings.push("Nessuna riga trovata: aggiungile a mano con “+ Riga”.");
  const noPrice = rows.filter((r) => !(r.prezzo > 0)).length;
  if (noPrice) warnings.push(`${noPrice} ${noPrice === 1 ? "riga senza prezzo" : "righe senza prezzo"} (molti DDT non riportano i prezzi: inseriscili dalla fattura).`);
  return { fornitore, piva, numero: String(numero || "").trim(), data, righe: rows, warnings };
}

const ddtKey = (d) => {
  const who = (d.piva || "").replace(/\D/g, "") || normTxt(d.fornitore);
  const num = String(d.numero || "").toUpperCase().replace(/\s+/g, "").replace(/^0+(?=\d)/, "");
  return who && num && d.data ? `${who}|${num}|${d.data}` : "";
};
const ddtImponibile = (d) => r2((d.righe || []).reduce((t, r) => t + lineTotal(r), 0));
const ddtIva = (d) => r2((d.righe || []).reduce((t, r) => t + lineIva(r), 0));

// ---------- aggregazioni ----------
function voceKey(d, r) {
  const who = (d.piva || "").replace(/\D/g, "") || normTxt(d.fornitore);
  const what = r.codice ? r.codice.toUpperCase().replace(/\s+/g, "") : normTxt(r.descrizione);
  return `${who}|${what}`;
}

function buildVoci(ddts) {
  const map = new Map();
  [...ddts]
    .sort((a, b) => (a.data < b.data ? -1 : a.data > b.data ? 1 : 0))
    .forEach((d) => {
      (d.righe || []).forEach((r) => {
        if (!r.descrizione && !r.codice) return;
        const k = voceKey(d, r);
        let v = map.get(k);
        if (!v) {
          v = { key: k, codice: r.codice, fornitore: d.fornitore || d.piva || "—", ums: new Set(), qty: 0, totale: 0, acquisti: [] };
          map.set(k, v);
        }
        v.descrizione = r.descrizione || r.codice; // vince la descrizione più recente
        if (r.um) v.ums.add(r.um);
        const q = Number(r.qty) || 0;
        v.qty += q;
        v.totale += lineTotal(r);
        v.acquisti.push({ data: d.data, qty: q, um: r.um, prezzo: r4(netPrice(r)), importo: lineTotal(r), numero: d.numero, ddtId: d.id });
      });
    });
  const voci = [...map.values()].map((v) => {
    const prezzi = v.acquisti.filter((a) => a.prezzo > 0).map((a) => a.prezzo);
    const min = prezzi.length ? Math.min(...prezzi) : 0;
    const max = prezzi.length ? Math.max(...prezzi) : 0;
    return {
      ...v,
      um: [...v.ums].join(" / "),
      umMisto: v.ums.size > 1,
      totale: r2(v.totale),
      prezzoMedio: v.qty > 0 ? v.totale / v.qty : 0,
      min,
      max,
      variabile: prezzi.length > 1 && max - min > 0.00005,
      diffPct: min > 0 ? ((max - min) / min) * 100 : 0,
    };
  });
  voci.sort((a, b) => String(a.descrizione).localeCompare(String(b.descrizione), "it", { sensitivity: "base" }));
  return voci;
}

function buildMonths(ddts) {
  const m = new Map();
  ddts.forEach((d) => {
    if (!d.data) return;
    const ym = d.data.slice(0, 7);
    if (!m.has(ym)) m.set(ym, new Map());
    const sup = m.get(ym);
    const name = d.fornitore || d.piva || "Fornitore non indicato";
    const s = sup.get(name) || { fornitore: name, n: 0, imponibile: 0, iva: 0 };
    s.n += 1;
    s.imponibile += ddtImponibile(d);
    s.iva += ddtIva(d);
    sup.set(name, s);
  });
  return [...m.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([ym, sup]) => {
      const list = [...sup.values()].map((s) => ({ ...s, imponibile: r2(s.imponibile), iva: r2(s.iva), totale: r2(s.imponibile + s.iva) }));
      list.sort((a, b) => a.fornitore.localeCompare(b.fornitore, "it"));
      const tot = list.reduce((t, s) => ({ n: t.n + s.n, imponibile: t.imponibile + s.imponibile, iva: t.iva + s.iva }), { n: 0, imponibile: 0, iva: 0 });
      return { ym, list, n: tot.n, imponibile: r2(tot.imponibile), iva: r2(tot.iva), totale: r2(tot.imponibile + tot.iva) };
    });
}

// ---------- export Excel (.xlsx) senza librerie esterne ----------
const CRC_TABLE = (() => {
  const t = [];
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function zipStore(files) {
  const enc = new TextEncoder();
  const parts = [];
  const central = [];
  let offset = 0;
  const u16 = (v) => [v & 255, (v >>> 8) & 255];
  const u32 = (v) => [v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255];
  files.forEach((f) => {
    const name = enc.encode(f.name);
    const data = enc.encode(f.content);
    const crc = crc32(data);
    const local = [0x50, 0x4b, 3, 4, ...u16(20), ...u16(0x0800), ...u16(0), ...u16(0), ...u16(0x21), ...u32(crc), ...u32(data.length), ...u32(data.length), ...u16(name.length), ...u16(0)];
    parts.push(new Uint8Array(local), name, data);
    central.push(new Uint8Array([0x50, 0x4b, 1, 2, ...u16(20), ...u16(20), ...u16(0x0800), ...u16(0), ...u16(0), ...u16(0x21), ...u32(crc), ...u32(data.length), ...u32(data.length), ...u16(name.length), ...u16(0), ...u16(0), ...u16(0), ...u16(0), ...u32(0), ...u32(offset)]), name);
    offset += local.length + name.length + data.length;
  });
  const centralSize = central.reduce((t, p) => t + p.length, 0);
  const end = new Uint8Array([0x50, 0x4b, 5, 6, ...u16(0), ...u16(0), ...u16(files.length), ...u16(files.length), ...u32(centralSize), ...u32(offset), ...u16(0)]);
  return new Blob([...parts, ...central, end], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
}
const xmlEsc = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
// stili: 0 testo · 1 grassetto · 2 euro · 3 euro grassetto · 4 data · 5 prezzo unitario (fino a 4 decimali) · 6 quantità · 7 quantità grassetto
// cella: testo/numero oppure { v, s } con s = stile
function sheetXml(rows, widths) {
  const body = rows
    .map((r, ri) => {
      const cells = r
        .map((cell, ci) => {
          const o = cell !== null && typeof cell === "object" ? cell : { v: cell };
          const ref = String.fromCharCode(65 + ci) + (ri + 1);
          const isNum = typeof o.v === "number";
          const st = o.s !== undefined ? o.s : isNum ? 2 : 0;
          if (o.v === "" || o.v === null || o.v === undefined) return `<c r="${ref}" s="${st}"/>`;
          if (isNum) return `<c r="${ref}" s="${st}"><v>${o.v}</v></c>`;
          return `<c r="${ref}" s="${st}" t="inlineStr"><is><t>${xmlEsc(o.v)}</t></is></c>`;
        })
        .join("");
      return `<row r="${ri + 1}">${cells}</row>`;
    })
    .join("");
  const cols = widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join("");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>${cols}</cols><sheetData>${body}</sheetData></worksheet>`;
}
function buildXlsx(sheets) {
  const X = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const ct = sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("");
  const wb = sheets.map((s, i) => `<sheet name="${xmlEsc(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("");
  const rel = sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("");
  const xf = (fmt, font) => `<xf numFmtId="${fmt}" fontId="${font}" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1"/>`;
  const styles =
    X +
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="4"><numFmt numFmtId="164" formatCode="#,##0.00"/><numFmt numFmtId="165" formatCode="dd/mm/yyyy"/><numFmt numFmtId="166" formatCode="#,##0.00##"/><numFmt numFmtId="167" formatCode="#,##0.###"/></numFmts><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    `<cellXfs count="8">${xf(0, 0)}${xf(0, 1)}${xf(164, 0)}${xf(164, 1)}${xf(165, 0)}${xf(166, 0)}${xf(167, 0)}${xf(167, 1)}</cellXfs>` +
    '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>';
  return zipStore([
    { name: "[Content_Types].xml", content: X + `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${ct}<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>` },
    { name: "_rels/.rels", content: X + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>' },
    { name: "xl/workbook.xml", content: X + `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${wb}</sheets></workbook>` },
    { name: "xl/_rels/workbook.xml.rels", content: X + `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rel}<Relationship Id="rIdS" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>` },
    { name: "xl/styles.xml", content: styles },
    ...sheets.map((s, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, content: sheetXml(s.rows, s.widths) })),
  ]);
}
const excelSerial = (iso) => (Date.UTC(Number(iso.slice(0, 4)), Number(iso.slice(5, 7)) - 1, Number(iso.slice(8, 10))) - Date.UTC(1899, 11, 30)) / 86400000;

// =====================================================================
// PAGINA
// =====================================================================
export function DdtPage({ ui }) {
  const { styles } = ui;
  const c = ui.colors;
  const [data, setData] = useState(null);
  const [projects, setProjects] = useState([]);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saveMsg, setSaveMsg] = useState("");
  const [queue, setQueue] = useState([]);
  const [log, setLog] = useState([]);
  const [busy, setBusy] = useState(false);
  const [filtro, setFiltro] = useState("");
  const [showArchive, setShowArchive] = useState(false);
  const [confirmDel, setConfirmDel] = useState(null);
  const fileRef = useRef(null);
  const failedRef = useRef(false);
  const dataRef = useRef(null);
  const queueRef = useRef([]);

  useEffect(() => {
    (async () => {
      try {
        const v = normalizeData(await kvGet(DDT_KEY));
        dataRef.current = v;
        setData(v);
      } catch (e) {
        failedRef.current = true;
        setLoadFailed(true);
        const v = defaults();
        dataRef.current = v;
        setData(v);
      }
      try {
        const p = await kvGet(PROJECTS_KEY);
        setProjects(Array.isArray(p) ? p.map((x) => x.name).filter(Boolean) : []);
      } catch (e) {
        setProjects([]);
      }
    })();
  }, []);

  const setQ = (fn) => {
    setQueue((prev) => {
      const next = typeof fn === "function" ? fn(prev) : fn;
      queueRef.current = next;
      return next;
    });
  };
  const flash = (m) => {
    setSaveMsg(m);
    setTimeout(() => setSaveMsg(""), 3000);
  };

  // rilegge l'archivio, applica la modifica e salva (così non si sovrascrive il lavoro di un altro utente)
  const commit = async (fn) => {
    if (failedRef.current) {
      flash("Archivio non raggiungibile: ricarica la pagina prima di salvare.");
      return { ok: false };
    }
    try {
      const fresh = normalizeData(await kvGet(DDT_KEY));
      const res = fn(fresh);
      if (res && res.abort) return { ok: false, msg: res.abort };
      await kvSet(DDT_KEY, res);
      dataRef.current = res;
      setData(res);
      flash("Salvato ✓");
      return { ok: true };
    } catch (e) {
      flash("Errore nel salvataggio");
      return { ok: false, msg: "Errore nel salvataggio: riprova." };
    }
  };

  const addLog = (name, msg, tone) => {
    const id = rid();
    setLog((l) => [{ id, name, msg, tone }, ...l].slice(0, 30));
    return (msg2, tone2) => setLog((l) => l.map((x) => (x.id === id ? { ...x, msg: msg2, tone: tone2 || x.tone } : x)));
  };

  const onFiles = async (e) => {
    const files = [...(e.target.files || [])];
    e.target.value = "";
    if (!files.length) return;
    setBusy(true);
    for (const f of files) {
      const upd = addLog(f.name, "Lettura…", "soft");
      try {
        if (!/\.pdf$/i.test(f.name) && f.type !== "application/pdf") {
          upd("Scartato: non è un PDF.", "red");
          continue;
        }
        const buf = await f.arrayBuffer();
        const hash = await sha256(buf);
        const d0 = dataRef.current || defaults();
        const sameFile = d0.ddts.find((d) => d.hash === hash) || queueRef.current.find((q) => q.hash === hash);
        if (sameFile) {
          upd(`Scartato: file già caricato${sameFile.numero ? ` (DDT n. ${sameFile.numero} del ${fmtDate(sameFile.data)})` : ""}.`, "red");
          continue;
        }
        const { pages, ocr } = await extractPages(buf, (m) => upd(m, "soft"));
        const p = parseDdt(pages, d0.settings);
        if (p.piva && d0.fornitori[p.piva]) p.fornitore = d0.fornitori[p.piva];
        const k = ddtKey(p);
        const dup = k && (d0.ddts.find((d) => ddtKey(d) === k) || queueRef.current.find((q) => ddtKey(q) === k));
        if (dup) {
          upd(`Scartato: DDT n. ${p.numero} del ${fmtDate(p.data)} di ${p.fornitore || p.piva} già presente.`, "red");
          continue;
        }
        if (ocr) p.warnings.unshift("Letto da scansione (OCR): controlla con attenzione numeri e descrizioni.");
        setQ((q) => [...q, { qid: rid(), hash, fileName: f.name, ocr, progetto: "", ...p }]);
        upd(`Pronto da verificare · ${p.righe.length} ${p.righe.length === 1 ? "riga" : "righe"}${ocr ? " · OCR" : ""}`, "green");
      } catch (err) {
        upd(
          err && err.message === "tesseract"
            ? "Errore: non riesco a caricare l'OCR (serve la connessione internet)."
            : "Errore di lettura: il PDF potrebbe essere protetto o danneggiato. Puoi inserirlo a mano.",
          "red"
        );
      }
    }
    setBusy(false);
  };

  const addManual = () => setQ((q) => [...q, { qid: rid(), hash: "", fileName: "Inserimento manuale", ocr: false, progetto: "", fornitore: "", piva: "", numero: "", data: "", righe: [mkRow({})], warnings: [] }]);

  const updQ = (qid, patch) => setQ((q) => q.map((x) => (x.qid === qid ? { ...x, ...patch } : x)));
  const updRow = (qid, id, patch) => setQ((q) => q.map((x) => (x.qid === qid ? { ...x, righe: x.righe.map((r) => (r.id === id ? { ...r, ...patch } : r)) } : x)));

  const confirmQ = async (item) => {
    if (!item.data) return updQ(item.qid, { err: "Inserisci la data del DDT." });
    if (!item.numero) return updQ(item.qid, { err: "Inserisci il numero del DDT." });
    if (!item.fornitore && !item.piva) return updQ(item.qid, { err: "Inserisci il fornitore." });
    const righe = item.righe.filter((r) => r.descrizione || r.codice || Number(r.qty));
    const res = await commit((d) => {
      const k = ddtKey(item);
      const dup = d.ddts.find((x) => ddtKey(x) === k && x.id !== item.existingId);
      if (dup) return { abort: `DDT già presente in archivio (n. ${dup.numero} del ${fmtDate(dup.data)}): scartalo.` };
      const rec = {
        id: item.existingId || rid(),
        hash: item.hash,
        fileName: item.fileName,
        ocr: !!item.ocr,
        fornitore: item.fornitore.trim(),
        piva: item.piva.replace(/\D/g, ""),
        numero: String(item.numero).trim(),
        data: item.data,
        progetto: item.progetto || "",
        righe: righe.map(({ id, codice, descrizione, um, qty, prezzo, sconto, iva }) => ({ id, codice, descrizione, um, qty: Number(qty) || 0, prezzo: Number(prezzo) || 0, sconto: sconto || "", iva: Number(iva) || 0 })),
        uploadedAt: item.uploadedAt || new Date().toISOString(),
      };
      const fornitori = { ...d.fornitori };
      if (rec.piva && rec.fornitore) fornitori[rec.piva] = rec.fornitore;
      const ddts = item.existingId ? d.ddts.map((x) => (x.id === item.existingId ? rec : x)) : [...d.ddts, rec];
      return { ...d, ddts, fornitori };
    });
    if (res.ok) setQ((q) => q.filter((x) => x.qid !== item.qid));
    else if (res.msg) updQ(item.qid, { err: res.msg });
  };

  if (!data) {
    return (
      <section style={styles.section} className="section-card no-print">
        <div style={styles.tableEmpty}>Caricamento DDT…</div>
      </section>
    );
  }

  // ---------- filtro e calcoli ----------
  const ddts = data.ddts.filter((d) => (filtro === "" ? true : filtro === NO_PROJECT ? !d.progetto : d.progetto === filtro));
  const voci = buildVoci(ddts);
  const months = buildMonths(ddts);
  const discrepanze = voci.filter((v) => v.variabile).sort((a, b) => b.diffPct - a.diffPct);
  const totImp = r2(ddts.reduce((t, d) => t + ddtImponibile(d), 0));
  const totIva = r2(ddts.reduce((t, d) => t + ddtIva(d), 0));
  const projOptions = [...new Set([...projects, ...data.ddts.map((d) => d.progetto).filter(Boolean)])].sort((a, b) => a.localeCompare(b, "it"));
  const filtroName = filtro === "" ? "Tutti i progetti" : filtro === NO_PROJECT ? "Senza progetto" : filtro;

  const downloadXlsx = () => {
    const B = (v) => ({ v, s: 1 });
    const s1 = [
      ["Voce descrizione", "Codice", "Fornitore", "UM", "Quantità", "Prezzo singola unità", "Prezzo totale", "Discrepanza prezzo"].map(B),
      ...voci.map((v) => [
        v.descrizione,
        v.codice || "",
        v.fornitore,
        v.um,
        { v: r4(v.qty), s: 6 },
        { v: v.variabile ? r4(v.prezzoMedio) : r4(v.max || v.prezzoMedio), s: 5 },
        { v: v.totale, s: 2 },
        v.variabile ? `Sì: da ${eurU(v.min)} a ${eurU(v.max)} (+${v.diffPct.toFixed(1)}%) · prezzo medio` : "",
      ]),
      [B("Totale"), "", "", "", "", "", { v: totImp, s: 3 }, ""],
    ];
    const s2 = [["Voce descrizione", "Data", "Quantità", "UM", "Prezzo singola unità", "Importo", "DDT n."].map(B)];
    voci.forEach((v) => {
      v.acquisti.forEach((a, i) => {
        s2.push([i === 0 ? { v: v.descrizione, s: 1 } : "", a.data ? { v: excelSerial(a.data), s: 4 } : "", { v: r4(a.qty), s: 6 }, a.um || "", { v: a.prezzo, s: 5 }, { v: a.importo, s: 2 }, a.numero || ""]);
      });
      if (v.acquisti.length > 1) s2.push(["", { v: "Totale", s: 1 }, { v: r4(v.qty), s: 7 }, v.um, "", { v: v.totale, s: 3 }, ""]);
    });
    const s3 = [["Mese", "Fornitore", "N. DDT", "Imponibile", "IVA", "Totale"].map(B)];
    months.forEach((m) => {
      m.list.forEach((s) => s3.push([monthLabel(m.ym), s.fornitore, s.n, { v: s.imponibile, s: 2 }, { v: s.iva, s: 2 }, { v: s.totale, s: 2 }]));
      s3.push([B(`Totale ${monthLabel(m.ym)}`), "", { v: m.n, s: 1 }, { v: m.imponibile, s: 3 }, { v: m.iva, s: 3 }, { v: m.totale, s: 3 }]);
    });
    const s4 = [["Voce descrizione", "Fornitore", "Data", "Prezzo singola unità", "DDT n."].map(B)];
    discrepanze.forEach((v) => {
      v.acquisti.forEach((a, i) => s4.push([i === 0 ? { v: v.descrizione, s: 1 } : "", i === 0 ? v.fornitore : "", a.data ? { v: excelSerial(a.data), s: 4 } : "", { v: a.prezzo, s: 5 }, a.numero || ""]));
    });
    const blob = buildXlsx([
      { name: "Riepilogo voci", rows: s1, widths: [48, 14, 30, 8, 12, 18, 16, 46] },
      { name: "Acquisti per data", rows: s2, widths: [48, 12, 12, 8, 18, 16, 10] },
      { name: "Fatture per mese", rows: s3, widths: [24, 34, 9, 16, 14, 16] },
      { name: "Discrepanze prezzo", rows: s4, widths: [48, 30, 12, 18, 10] },
    ]);
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `ddt-${filtroName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}.xlsx`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  // ---------- stili locali ----------
  const th = { padding: "10px 10px", textAlign: "right", fontWeight: 500, whiteSpace: "nowrap", position: "sticky", top: 0, background: c.surface };
  const thL = { ...th, textAlign: "left" };
  const td = { padding: "8px 10px", borderTop: `1px solid ${c.border}`, whiteSpace: "nowrap", fontSize: 13, color: c.ink, textAlign: "right", fontFamily: "'JetBrains Mono', monospace" };
  const tdText = { ...td, textAlign: "left", fontFamily: "'Inter', sans-serif", whiteSpace: "normal" };
  const mini = { fontSize: 12.5, color: c.inkSoft };
  const smallIn = { ...styles.input, padding: "6px 8px", fontSize: 12.5 };
  const linkBtn = (color) => ({ background: "none", border: "none", color, cursor: "pointer", fontSize: 13, padding: 0 });
  const toneCol = (t) => (t === "red" ? c.red : t === "green" ? c.green : c.inkSoft);
  const tableBox = { marginTop: 14, overflowX: "auto", maxHeight: 520, overflowY: "auto", border: `1px solid ${c.border}`, borderRadius: 10 };

  return (
    <>
      {/* ---------- caricamento ---------- */}
      <section style={styles.section} className="section-card no-print">
        <div style={styles.sectionHeadRow}>
          <div style={styles.eyebrowSmall}>DDT fornitori · caricamento</div>
          <span style={{ fontSize: 12.5, color: /Errore|raggiungibile/.test(saveMsg) ? c.red : c.inkSoft }}>{saveMsg}</span>
        </div>
        {loadFailed && (
          <div style={{ fontSize: 12.5, color: c.red, marginBottom: 12 }}>
            Archivio non raggiungibile in questo momento: per non sovrascrivere i dati esistenti non salvo nulla. Ricarica la pagina.
          </div>
        )}
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center" }}>
          <input ref={fileRef} type="file" accept="application/pdf,.pdf" multiple style={{ display: "none" }} onChange={onFiles} />
          <button style={styles.pdfBtn} onClick={() => fileRef.current && fileRef.current.click()} disabled={busy}>
            {busy ? "Lettura in corso…" : "⬆ Carica DDT (PDF)"}
          </button>
          <button style={styles.saveNowBtn} onClick={addManual}>
            + Inserisci a mano
          </button>
          <span style={mini}>
            {data.ddts.length} DDT in archivio · puoi selezionare più file insieme
          </span>
        </div>
        {log.length > 0 && (
          <div style={{ marginTop: 14, display: "flex", flexDirection: "column", gap: 4 }}>
            {log.slice(0, 10).map((l) => (
              <div key={l.id} style={{ fontSize: 12.5, display: "flex", gap: 10 }}>
                <span style={{ color: c.ink, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: 320 }}>{l.name}</span>
                <span style={{ color: toneCol(l.tone) }}>{l.msg}</span>
              </div>
            ))}
            {log.length > 0 && !busy && (
              <button style={{ ...linkBtn(c.inkFaint), alignSelf: "flex-start", fontSize: 12, marginTop: 4 }} onClick={() => setLog([])}>
                Pulisci messaggi
              </button>
            )}
          </div>
        )}
        <div style={{ ...mini, marginTop: 12, lineHeight: 1.5, fontSize: 12 }}>
          La lettura avviene nel tuo browser ed è gratuita: i PDF digitali vengono letti subito, le scansioni con l’OCR (più lento e meno preciso). Ogni DDT passa
          dalla verifica prima di essere salvato. Doppioni scartati in automatico: stesso file, oppure stesso fornitore + numero + data. I PDF non vengono archiviati,
          solo i dati letti.
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 12, flexWrap: "wrap" }}>
          <span style={{ ...mini, fontSize: 12 }}>P.IVA delle nostre società (non vengono scambiate per il fornitore):</span>
          <input
            style={{ ...smallIn, width: 320 }}
            defaultValue={data.settings.mieiPiva}
            placeholder="es. 14445640965, …"
            onBlur={(e) => {
              const v = e.target.value.trim();
              if (v !== data.settings.mieiPiva) commit((d) => ({ ...d, settings: { ...d.settings, mieiPiva: v } }));
            }}
          />
        </div>
      </section>

      {/* ---------- verifica ---------- */}
      {queue.map((q) => {
        const imp = r2(q.righe.reduce((t, r) => t + lineTotal(r), 0));
        const iva = r2(q.righe.reduce((t, r) => t + lineIva(r), 0));
        const cols = "1fr 2.6fr 0.6fr 0.8fr 1fr 0.7fr 0.6fr 1fr 28px";
        return (
          <section key={q.qid} style={{ ...styles.section, borderColor: c.teal }} className="section-card no-print">
            <div style={styles.sectionHeadRow}>
              <div style={styles.eyebrowSmall}>
                {q.existingId ? "Modifica DDT" : "Da verificare"} · {q.fileName}
              </div>
              <div style={{ display: "flex", gap: 10 }}>
                <button style={styles.pdfBtn} onClick={() => confirmQ(q)}>
                  ✓ Conferma e salva
                </button>
                <button style={styles.removeProjectBtn} onClick={() => setQ((x) => x.filter((y) => y.qid !== q.qid))}>
                  {q.existingId ? "Annulla" : "Scarta"}
                </button>
              </div>
            </div>
            {(q.warnings || []).length > 0 && (
              <div style={{ borderLeft: `4px solid ${c.amber}`, background: c.surfaceAlt, borderRadius: 8, padding: "8px 12px", marginBottom: 14 }}>
                {q.warnings.map((w, i) => (
                  <div key={i} style={{ fontSize: 12.5, color: c.inkSoft, lineHeight: 1.6 }}>
                    • {w}
                  </div>
                ))}
              </div>
            )}
            {q.err && <div style={{ fontSize: 13, color: c.red, marginBottom: 12, fontWeight: 600 }}>{q.err}</div>}
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))", gap: 12 }}>
              <label style={{ display: "flex", flexDirection: "column", gap: 6, gridColumn: "span 2" }}>
                <span style={styles.chipLabel}>Fornitore</span>
                <input style={styles.input} value={q.fornitore} onChange={(e) => updQ(q.qid, { fornitore: e.target.value, err: "" })} />
              </label>
              <label style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                <span style={styles.chipLabel}>P.IVA fornitore</span>
                <input style={styles.input} value={q.piva} onChange={(e) => updQ(q.qid, { piva: e.target.value.replace(/[^\d]/g, "").slice(0, 11), err: "" })} />
              </label>
              <label style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                <span style={styles.chipLabel}>Numero DDT</span>
                <input style={styles.input} value={q.numero} onChange={(e) => updQ(q.qid, { numero: e.target.value, err: "" })} />
              </label>
              <label style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                <span style={styles.chipLabel}>Data DDT</span>
                <input type="date" style={{ ...styles.input, colorScheme: "dark" }} value={q.data} onChange={(e) => updQ(q.qid, { data: e.target.value, err: "" })} />
              </label>
              <label style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                <span style={styles.chipLabel}>Progetto</span>
                <select style={styles.select} value={q.progetto} onChange={(e) => updQ(q.qid, { progetto: e.target.value })}>
                  <option value="">— nessuno —</option>
                  {projOptions.map((p) => (
                    <option key={p} value={p}>
                      {p}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div style={{ marginTop: 16, overflowX: "auto" }}>
              <div style={{ minWidth: 860 }}>
                <div style={{ ...styles.tableHeaderRow, gridTemplateColumns: cols }}>
                  <div>Codice</div>
                  <div>Descrizione</div>
                  <div>UM</div>
                  <div style={{ textAlign: "right" }}>Quantità</div>
                  <div style={{ textAlign: "right" }}>Prezzo</div>
                  <div style={{ textAlign: "right" }}>Sc. %</div>
                  <div style={{ textAlign: "right" }}>IVA %</div>
                  <div style={{ textAlign: "right" }}>Importo</div>
                  <div />
                </div>
                {q.righe.map((r) => (
                  <div key={r.id} style={{ ...styles.tableRow, gridTemplateColumns: cols }}>
                    <input style={smallIn} value={r.codice} onChange={(e) => updRow(q.qid, r.id, { codice: e.target.value })} />
                    <input style={smallIn} value={r.descrizione} onChange={(e) => updRow(q.qid, r.id, { descrizione: e.target.value })} />
                    <input style={smallIn} value={r.um} onChange={(e) => updRow(q.qid, r.id, { um: e.target.value.toUpperCase() })} />
                    <DecField style={{ ...smallIn, textAlign: "right" }} value={r.qty} onChange={(v) => updRow(q.qid, r.id, { qty: v })} />
                    <DecField style={{ ...smallIn, textAlign: "right", ...(r.prezzo > 0 ? {} : { borderColor: c.amber }) }} value={r.prezzo} onChange={(v) => updRow(q.qid, r.id, { prezzo: v })} />
                    <input style={{ ...smallIn, textAlign: "right" }} value={r.sconto} placeholder="—" onChange={(e) => updRow(q.qid, r.id, { sconto: e.target.value.replace(/[^\d,.+]/g, "") })} />
                    <DecField style={{ ...smallIn, textAlign: "right" }} value={r.iva} onChange={(v) => updRow(q.qid, r.id, { iva: v })} />
                    <div style={{ textAlign: "right", fontFamily: "'JetBrains Mono', monospace", fontSize: 12.5 }}>{eur2(lineTotal(r))}</div>
                    <button style={styles.rowDeleteBtn} aria-label="Elimina riga" onClick={() => updQ(q.qid, { righe: q.righe.filter((x) => x.id !== r.id) })}>
                      ×
                    </button>
                  </div>
                ))}
              </div>
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 10, flexWrap: "wrap", gap: 10 }}>
              <button style={styles.addRowBtn} onClick={() => updQ(q.qid, { righe: [...q.righe, mkRow({})] })}>
                + Riga
              </button>
              <div style={{ fontFamily: "'JetBrains Mono', monospace", fontSize: 13, color: c.inkSoft }}>
                Imponibile <b style={{ color: c.ink }}>{eur2(imp)}</b> · IVA {eur2(iva)} · Totale <b style={{ color: c.teal }}>{eur2(imp + iva)}</b>
              </div>
            </div>
            <div style={{ ...mini, fontSize: 12, marginTop: 8 }}>
              Prezzo = prezzo unitario di listino del DDT; lo sconto (anche in cascata, es. 10+5) viene applicato nell’importo e nei riepiloghi.
            </div>
          </section>
        );
      })}

      {/* ---------- filtro + archivio ---------- */}
      <section style={styles.section} className="section-card no-print">
        <div style={styles.sectionHeadRow}>
          <div style={styles.eyebrowSmall}>Archivio DDT</div>
          <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
            <label style={{ ...mini, display: "flex", alignItems: "center", gap: 6 }}>
              Progetto:
              <select style={styles.select} value={filtro} onChange={(e) => setFiltro(e.target.value)}>
                <option value="">Tutti</option>
                {projOptions.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
                <option value={NO_PROJECT}>Senza progetto</option>
              </select>
            </label>
            <button style={styles.saveNowBtn} onClick={downloadXlsx} disabled={!ddts.length}>
              ⬇ Scarica Excel
            </button>
          </div>
        </div>
        <div style={styles.chipsRow}>
          <div style={styles.chip}>
            <span style={styles.chipLabel}>DDT</span>
            <span style={styles.chipValue}>{ddts.length}</span>
          </div>
          <div style={styles.chip}>
            <span style={styles.chipLabel}>Voci diverse</span>
            <span style={styles.chipValue}>{voci.length}</span>
          </div>
          <div style={styles.chip}>
            <span style={styles.chipLabel}>Imponibile</span>
            <span style={styles.chipValue}>{eur2(totImp)}</span>
          </div>
          <div style={styles.chip}>
            <span style={styles.chipLabel}>IVA</span>
            <span style={styles.chipValue}>{eur2(totIva)}</span>
          </div>
          <div style={{ ...styles.chip, ...styles.chipTotal }}>
            <span style={styles.chipLabel}>Totale con IVA</span>
            <span style={styles.chipValue}>{eur2(totImp + totIva)}</span>
          </div>
          <div style={{ ...styles.chip, ...(discrepanze.length ? { borderColor: c.amber } : {}) }}>
            <span style={styles.chipLabel}>Discrepanze di prezzo</span>
            <span style={{ ...styles.chipValue, color: discrepanze.length ? c.amber : c.ink }}>{discrepanze.length}</span>
          </div>
        </div>

        {ddts.length > 0 && (
          <div style={{ marginTop: 14 }}>
            <button style={{ ...styles.saveNowBtn, background: "transparent", color: c.inkSoft }} onClick={() => setShowArchive((v) => !v)}>
              {showArchive ? "▲ Nascondi elenco DDT" : `▼ Mostra elenco DDT (${ddts.length})`}
            </button>
          </div>
        )}
        {showArchive && ddts.length > 0 && (
          <div style={tableBox}>
            <table style={{ borderCollapse: "collapse", width: "100%", minWidth: 820 }}>
              <thead>
                <tr style={{ ...styles.tableHeaderRow, display: "table-row" }}>
                  <th style={thL}>Data</th>
                  <th style={thL}>Fornitore</th>
                  <th style={thL}>N.</th>
                  <th style={thL}>Progetto</th>
                  <th style={th}>Righe</th>
                  <th style={th}>Imponibile</th>
                  <th style={th} />
                </tr>
              </thead>
              <tbody>
                {[...ddts]
                  .sort((a, b) => (a.data < b.data ? 1 : a.data > b.data ? -1 : 0))
                  .map((d) => (
                    <tr key={d.id}>
                      <td style={{ ...td, textAlign: "left" }}>{fmtDate(d.data)}</td>
                      <td style={tdText}>
                        {d.fornitore || d.piva}
                        {d.ocr ? <span style={{ color: c.inkFaint, fontSize: 11 }}> · OCR</span> : null}
                      </td>
                      <td style={{ ...td, textAlign: "left" }}>{d.numero}</td>
                      <td style={{ ...tdText, color: d.progetto ? c.ink : c.inkFaint }}>{d.progetto || "—"}</td>
                      <td style={td}>{(d.righe || []).length}</td>
                      <td style={td}>{eur2(ddtImponibile(d))}</td>
                      <td style={{ ...td, textAlign: "right" }}>
                        <button
                          style={{ ...linkBtn(c.teal), marginRight: 12 }}
                          onClick={() => {
                            if (queue.some((x) => x.existingId === d.id)) return;
                            setQ((x) => [...x, { ...d, qid: rid(), existingId: d.id, righe: (d.righe || []).map((r) => ({ ...r })), warnings: [] }]);
                            window.scrollTo({ top: 0, behavior: "smooth" });
                          }}
                        >
                          Modifica
                        </button>
                        {confirmDel === d.id ? (
                          <>
                            <button
                              style={{ ...linkBtn(c.red), fontWeight: 700, marginRight: 8 }}
                              onClick={async () => {
                                await commit((x) => ({ ...x, ddts: x.ddts.filter((y) => y.id !== d.id) }));
                                setConfirmDel(null);
                              }}
                            >
                              Conferma
                            </button>
                            <button style={linkBtn(c.inkSoft)} onClick={() => setConfirmDel(null)}>
                              Annulla
                            </button>
                          </>
                        ) : (
                          <button style={linkBtn(c.red)} onClick={() => setConfirmDel(d.id)}>
                            Elimina
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        )}
        {data.ddts.length === 0 && <div style={{ ...styles.tableEmpty, marginTop: 10 }}>Nessun DDT salvato. Caricane uno qui sopra.</div>}
      </section>

      {ddts.length > 0 && (
        <>
          {/* ---------- tabella 1: riepilogo voci ---------- */}
          <section style={styles.section} className="section-card no-print">
            <div style={styles.sectionHeadRow}>
              <div style={styles.eyebrowSmall}>Riepilogo voci · {filtroName}</div>
            </div>
            <div style={tableBox}>
              <table style={{ borderCollapse: "collapse", width: "100%", minWidth: 820 }}>
                <thead>
                  <tr style={{ ...styles.tableHeaderRow, display: "table-row" }}>
                    <th style={thL}>Voce descrizione</th>
                    <th style={thL}>Fornitore</th>
                    <th style={thL}>UM</th>
                    <th style={th}>Quantità</th>
                    <th style={th}>Prezzo singola unità</th>
                    <th style={th}>Prezzo totale</th>
                  </tr>
                </thead>
                <tbody>
                  {voci.map((v) => (
                    <tr key={v.key}>
                      <td style={tdText}>
                        {v.descrizione}
                        {v.codice ? <span style={{ color: c.inkFaint, fontSize: 11 }}> · {v.codice}</span> : null}
                      </td>
                      <td style={{ ...tdText, color: c.inkSoft }}>{v.fornitore}</td>
                      <td style={{ ...tdText, color: v.umMisto ? c.amber : c.inkSoft }} title={v.umMisto ? "Unità di misura diverse tra un DDT e l'altro: la quantità sommata va controllata" : ""}>
                        {v.um || "—"}
                      </td>
                      <td style={td}>{qtyFmt(v.qty)}</td>
                      <td style={{ ...td, color: v.variabile ? c.amber : c.ink }} title={v.variabile ? `Prezzo cambiato: da ${eurU(v.min)} a ${eurU(v.max)}` : ""}>
                        {v.variabile ? `⚠ ${eurU(v.prezzoMedio)} medio` : eurU(v.max || v.prezzoMedio)}
                      </td>
                      <td style={{ ...td, fontWeight: 600 }}>{eur2(v.totale)}</td>
                    </tr>
                  ))}
                  <tr>
                    <td style={{ ...tdText, fontWeight: 700 }} colSpan={5}>
                      Totale imponibile
                    </td>
                    <td style={{ ...td, fontWeight: 700, color: c.teal }}>{eur2(totImp)}</td>
                  </tr>
                </tbody>
              </table>
            </div>
            <div style={{ ...mini, fontSize: 12, marginTop: 10, lineHeight: 1.5 }}>
              Voci in ordine alfabetico, unite per fornitore + codice articolo (o descrizione se manca il codice). Prezzi al netto degli sconti, IVA esclusa. ⚠ = il prezzo
              unitario è cambiato fra un acquisto e l’altro: vedi “Discrepanze di prezzo”.
            </div>
          </section>

          {/* ---------- discrepanze ---------- */}
          <section style={{ ...styles.section, ...(discrepanze.length ? { borderColor: c.amber } : {}) }} className="section-card no-print">
            <div style={styles.sectionHeadRow}>
              <div style={styles.eyebrowSmall}>Discrepanze di prezzo</div>
            </div>
            {discrepanze.length === 0 ? (
              <div style={{ fontSize: 13, color: c.green }}>● Nessuna discrepanza: ogni voce comprata più volte ha sempre lo stesso prezzo unitario.</div>
            ) : (
              <div style={tableBox}>
                <table style={{ borderCollapse: "collapse", width: "100%", minWidth: 760 }}>
                  <thead>
                    <tr style={{ ...styles.tableHeaderRow, display: "table-row" }}>
                      <th style={thL}>Voce</th>
                      <th style={th}>Prezzo min</th>
                      <th style={th}>Prezzo max</th>
                      <th style={th}>Differenza</th>
                      <th style={thL}>Prezzi per data</th>
                    </tr>
                  </thead>
                  <tbody>
                    {discrepanze.map((v) => (
                      <tr key={v.key}>
                        <td style={tdText}>
                          {v.descrizione}
                          <div style={{ color: c.inkFaint, fontSize: 11 }}>{v.fornitore}</div>
                        </td>
                        <td style={td}>{eurU(v.min)}</td>
                        <td style={td}>{eurU(v.max)}</td>
                        <td style={{ ...td, color: c.amber, fontWeight: 700 }}>+{v.diffPct.toFixed(1)}%</td>
                        <td style={{ ...tdText, fontSize: 12.5, color: c.inkSoft }}>
                          {v.acquisti
                            .filter((a) => a.prezzo > 0)
                            .map((a, i) => (
                              <div key={i}>
                                {fmtDate(a.data)}: <b style={{ color: a.prezzo === v.max ? c.amber : c.ink }}>{eurU(a.prezzo)}</b>
                                <span style={{ color: c.inkFaint }}> · DDT {a.numero}</span>
                              </div>
                            ))}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* ---------- tabella 2: acquisti per data ---------- */}
          <section style={styles.section} className="section-card no-print">
            <div style={styles.sectionHeadRow}>
              <div style={styles.eyebrowSmall}>Acquisti per voce e data</div>
            </div>
            <div style={tableBox}>
              <table style={{ borderCollapse: "collapse", width: "100%", minWidth: 760 }}>
                <thead>
                  <tr style={{ ...styles.tableHeaderRow, display: "table-row" }}>
                    <th style={thL}>Voce descrizione</th>
                    <th style={thL}>Data</th>
                    <th style={th}>Quantità</th>
                    <th style={th}>Prezzo singola unità</th>
                    <th style={th}>Importo</th>
                    <th style={thL}>DDT</th>
                  </tr>
                </thead>
                <tbody>
                  {voci.map((v) =>
                    v.acquisti.map((a, i) => (
                      <tr key={`${v.key}-${i}`}>
                        <td style={{ ...tdText, borderTop: i === 0 ? `1px solid ${c.border}` : "none", fontWeight: 600 }}>{i === 0 ? v.descrizione : ""}</td>
                        <td style={{ ...td, textAlign: "left", borderTop: i === 0 ? td.borderTop : `1px dashed ${c.border}` }}>{fmtDate(a.data)}</td>
                        <td style={{ ...td, borderTop: i === 0 ? td.borderTop : `1px dashed ${c.border}` }}>
                          {qtyFmt(a.qty)} <span style={{ color: c.inkFaint, fontSize: 11 }}>{a.um}</span>
                        </td>
                        <td style={{ ...td, borderTop: i === 0 ? td.borderTop : `1px dashed ${c.border}`, color: v.variabile ? c.amber : c.ink }}>{eurU(a.prezzo)}</td>
                        <td style={{ ...td, borderTop: i === 0 ? td.borderTop : `1px dashed ${c.border}` }}>{eur2(a.importo)}</td>
                        <td style={{ ...td, textAlign: "left", color: c.inkSoft, borderTop: i === 0 ? td.borderTop : `1px dashed ${c.border}` }}>n. {a.numero}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </section>

          {/* ---------- importi per mese ---------- */}
          <section style={styles.section} className="section-card no-print">
            <div style={styles.sectionHeadRow}>
              <div style={styles.eyebrowSmall}>Importo fatture per mese</div>
            </div>
            <div style={tableBox}>
              <table style={{ borderCollapse: "collapse", width: "100%", minWidth: 680 }}>
                <thead>
                  <tr style={{ ...styles.tableHeaderRow, display: "table-row" }}>
                    <th style={thL}>Mese / fornitore</th>
                    <th style={th}>N. DDT</th>
                    <th style={th}>Imponibile</th>
                    <th style={th}>IVA</th>
                    <th style={th}>Totale</th>
                  </tr>
                </thead>
                <tbody>
                  {months.map((m) => (
                    <React.Fragment key={m.ym}>
                      <tr style={{ background: c.surfaceAlt }}>
                        <td style={{ ...tdText, fontWeight: 700 }}>{monthLabel(m.ym)}</td>
                        <td style={{ ...td, fontWeight: 700 }}>{m.n}</td>
                        <td style={{ ...td, fontWeight: 700 }}>{eur2(m.imponibile)}</td>
                        <td style={{ ...td, fontWeight: 700 }}>{eur2(m.iva)}</td>
                        <td style={{ ...td, fontWeight: 700, color: c.teal }}>{eur2(m.totale)}</td>
                      </tr>
                      {m.list.map((s) => (
                        <tr key={s.fornitore}>
                          <td style={{ ...tdText, paddingLeft: 26, color: c.inkSoft }}>{s.fornitore}</td>
                          <td style={td}>{s.n}</td>
                          <td style={td}>{eur2(s.imponibile)}</td>
                          <td style={td}>{eur2(s.iva)}</td>
                          <td style={td}>{eur2(s.totale)}</td>
                        </tr>
                      ))}
                    </React.Fragment>
                  ))}
                </tbody>
              </table>
            </div>
            <div style={{ ...mini, fontSize: 12, marginTop: 10, lineHeight: 1.5 }}>
              Stima della fattura differita di fine mese: somma dei DDT di ogni fornitore per mese della data DDT. Confrontala con la fattura vera (spese di trasporto,
              arrotondamenti o DDT fatturati il mese dopo possono dare piccole differenze).
            </div>
          </section>
        </>
      )}
    </>
  );
}

// campo numerico che accetta la virgola (es. 0,654) senza trattare il punto come migliaia
function DecField({ value, onChange, style }) {
  const show = (v) => (v === "" || v == null ? "" : String(v).replace(".", ","));
  const [raw, setRaw] = useState(show(value));
  const [focused, setFocused] = useState(false);
  useEffect(() => {
    if (!focused) setRaw(show(value));
  }, [value, focused]);
  return (
    <input
      type="text"
      inputMode="decimal"
      style={style}
      value={raw}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      onChange={(e) => {
        const v = e.target.value.replace(/[^0-9.,-]/g, "");
        setRaw(v);
        if (v === "" || v === "-") return onChange(0);
        // con la virgola: il punto è delle migliaia; senza virgola il punto è il decimale (es. 3.29)
        const n = v.includes(",") ? Number(v.replace(/\./g, "").replace(",", ".")) : Number(v);
        if (Number.isFinite(n)) onChange(n);
      }}
    />
  );
}
