/* Saathi backend: zero dependencies, Node 18+.
   Serves public/ and implements /api/{config,tts,stt,translate,scan,chat,pointers,selftest}.
   The Gemini key lives only in the GEMINI_API_KEY environment variable. */
const http = require("http");
const fs = require("fs");
const path = require("path");

const KEY = process.env.GEMINI_API_KEY || "";
const PORT = +process.env.PORT || 3000;
const BASE = "https://generativelanguage.googleapis.com/v1beta/models/";
const MODELS = (process.env.TEXT_MODELS || "gemini-2.5-flash,gemini-2.5-flash-lite").split(",");
const TTSM = (process.env.TTS_MODELS || "gemini-3.8-flash-lite-tts,gemini-2.5-flash-preview-tts").split(",");
const NAMES = { en: "English", hi: "Hindi", kn: "Kannada", ta: "Tamil", te: "Telugu", bn: "Bengali", mr: "Marathi", es: "Spanish", fr: "French", ar: "Arabic" };
const MAX_BODY = 12 * 1024 * 1024;
let ttsDead = false;

/* ---------- Gemini helpers ---------- */
async function gem(body, models = MODELS) {
  if (!KEY) throw new Error("Server has no GEMINI_API_KEY set.");
  let last = "Gemini error";
  for (const m of models) {
    const r = await fetch(`${BASE}${m}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": KEY },
      body: JSON.stringify(body),
    });
    const j = await r.json().catch(() => ({}));
    if (r.ok) return j;
    last = (j.error && j.error.message) || last;
    if (![404, 429, 503].includes(r.status)) throw new Error(last);
  }
  throw new Error(last);
}
const text = (j) =>
  (((j.candidates || [])[0] || {}).content?.parts || []).map((p) => p.text || "").join("");

function wav(pcm, rate) {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + pcm.length, 4); h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34); h.write("data", 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}
const lname = (l) => NAMES[l] || "English";

/* ---------- API handlers ---------- */
const API = {
  async config() {
    return { google: !!KEY && !ttsDead, claude: !!KEY };
  },

  async tts(d) {
    if (ttsDead) throw new Error("Gemini voice unavailable");
    try {
      const j = await gem(
        {
          contents: [{ parts: [{ text: String(d.text || "").slice(0, 3000) }] }],
          generationConfig: {
            responseModalities: ["AUDIO"],
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Kore" } } },
          },
        },
        TTSM
      );
      const p = j.candidates[0].content.parts[0].inlineData;
      const rate = +((/rate=(\d+)/.exec(p.mimeType || "") || [])[1] || 24000);
      return { audio: wav(Buffer.from(p.data, "base64"), rate).toString("base64"), mime: "audio/wav" };
    } catch (e) {
      ttsDead = true; // stop retrying; the frontend falls back to device voices
      throw e;
    }
  },

  async stt(d) {
    // Frontend sends base64 16 kHz mono 16-bit PCM
    const audio = wav(Buffer.from(d.audio || "", "base64"), 16000).toString("base64");
    const j = await gem({
      contents: [{ parts: [
        { inline_data: { mime_type: "audio/wav", data: audio } },
        { text: `Transcribe this speech exactly. It is most likely ${lname(d.lang)}. Return only the transcript, nothing else. If there is no speech, return an empty string.` },
      ] }],
    });
    return { text: text(j).trim() };
  },

  async translate(d) {
    const j = await gem({
      contents: [{ parts: [{ text: `Translate into ${lname(d.lang)}. Return only the translation.\n\n${String(d.text || "").slice(0, 6000)}` }] }],
    });
    return { text: text(j).trim() };
  },

  async scan(d) {
    const x = lname(d.lang);
    const prompt =
      `You are Saathi, helping a person with a language barrier understand an official document in the photo. 1) Read ALL text in the image (OCR). 2) Explain it in ${x} using very simple, kind, everyday words. 3) Work out what rights, benefits, entitlements or opportunities it may give the person, and what they must do next. Never invent facts; say if unsure. Return ONLY JSON: ` +
      '{"docType":"","originalLanguage":"","originalText":"text as written (shortened if very long)","summary":"2-3 sentences","entitlements":[],"nextSteps":[],"deadlines":[],"bringAlong":[],"possibilities":["what they could achieve in life: education, work, health, housing, money"],"warnings":[]}. ' +
      `Everything except originalText and originalLanguage must be in ${x}. Use empty arrays if nothing applies.`;
    const j = await gem({
      contents: [{ parts: [{ inline_data: { mime_type: "image/jpeg", data: d.image } }, { text: prompt }] }],
      generationConfig: { responseMimeType: "application/json" },
    });
    const t = text(j);
    return JSON.parse(t.slice(t.indexOf("{"), t.lastIndexOf("}") + 1));
  },

  async chat(d) {
    const x = lname(d.lang);
    const system =
      `You are Saathi, a warm, patient helper for people who face language barriers and are trying to understand official documents, claim benefits and plan their future. Reply ONLY in ${x}, in simple everyday words. Sound like a kind neighbour on a phone call: 2 to 4 short sentences, no bullet points, no markdown, no emojis (your words are spoken aloud). Give one clear next step at a time. You give general guidance, not legal advice; when something is important or uncertain, say to confirm at the official office. Never invent deadlines, amounts or office names.` +
      (d.doc ? "\n\nThe user scanned this document; use it:\n" + JSON.stringify(d.doc).slice(0, 6000) : "");
    const m = (d.messages || []).filter((q) => q && q.content);
    while (m.length && m[0].role !== "user") m.shift();
    const j = await gem({
      systemInstruction: { parts: [{ text: system }] },
      contents: m.map((q) => ({ role: q.role === "assistant" ? "model" : "user", parts: [{ text: String(q.content) }] })),
      generationConfig: { maxOutputTokens: 600 },
    });
    return { text: text(j).trim() };
  },

  async pointers(d) {
    const x = lname(d.lang);
    const body = {
      contents: [{ parts: [{ text:
        "A person with a language barrier scanned this document: " + JSON.stringify(d.doc).slice(0, 3500) +
        `\n\nGive practical pointers in ${x}, very simple words, no markdown: 1) schemes, benefits or rights that may apply, 2) the official office, website or helpline, 3) documents to carry, 4) deadlines, 5) common mistakes, 6) free help (NGOs, legal aid). Use the country in the document; if unclear, say which you assumed. Say what must be confirmed.` }] }],
    };
    let j;
    try { j = await gem({ ...body, tools: [{ google_search: {} }] }); }
    catch { j = await gem(body); }
    return { text: text(j).trim() };
  },

  async selftest() {
    let tts = false;
    if (KEY && !ttsDead) { try { await API.tts({ text: "Hello" }); tts = true; } catch {} }
    const out = {};
    for (const l of Object.keys(NAMES)) {
      out[l] = { voice: tts ? "Gemini voice" : "device default", stt: KEY ? "ok" : "server has no API key" };
    }
    return out;
  },
};

/* ---------- Tiny per-IP rate limit (60 requests / minute) ---------- */
const hits = new Map();
function limited(ip) {
  const now = Date.now(), w = (hits.get(ip) || []).filter((t) => now - t < 60000);
  w.push(now); hits.set(ip, w);
  return w.length > 60;
}
setInterval(() => hits.clear(), 10 * 60 * 1000).unref();

/* ---------- HTTP server ---------- */
const PUB = path.join(__dirname, "public");
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".svg": "image/svg+xml", ".json": "application/json" };

function send(res, code, obj) {
  const b = JSON.stringify(obj);
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(b);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error("Request too large")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://x");
    const m = url.pathname.match(/^\/api\/([a-z]+)$/);
    if (m) {
      const fn = API[m[1]];
      if (!fn) return send(res, 404, { error: "Unknown endpoint" });
      if (limited(req.socket.remoteAddress)) return send(res, 429, { error: "Too many requests. Please wait a minute." });
      let data = {};
      if (req.method === "POST") {
        const raw = await readBody(req);
        try { data = raw ? JSON.parse(raw) : {}; } catch { return send(res, 400, { error: "Bad JSON" }); }
      }
      try { return send(res, 200, await fn(data)); }
      catch (e) { return send(res, 500, { error: e.message }); }
    }
    // static files
    let p = path.normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, "");
    if (p === "/" || p === "\\") p = "/index.html";
    const file = path.join(PUB, p);
    if (!file.startsWith(PUB)) { res.writeHead(403); return res.end(); }
    fs.readFile(file, (err, buf) => {
      if (err) { res.writeHead(404); return res.end("Not found"); }
      res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream" });
      res.end(buf);
    });
  } catch (e) {
    send(res, 500, { error: e.message });
  }
}).listen(PORT, () => {
  console.log(`Saathi running at http://localhost:${PORT}`);
  if (!KEY) console.log("Warning: GEMINI_API_KEY is not set. AI features are off; browser voice still works.");
});
