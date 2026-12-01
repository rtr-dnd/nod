// うなずきカード — 長文を「頷ける単位」のカードにして一枚ずつ読むための実験サーバ
// LLM 呼び出しは Claude Code CLI (`claude -p`) を子プロセスで起動する(サブスクリプション内で動く)
import http from "node:http";
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, appendFileSync, rmSync } from "node:fs";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import os from "node:os";

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || "0.0.0.0";
const ROOT = path.dirname(new URL(import.meta.url).pathname);
const CLAUDE = process.env.CLAUDE_BIN || path.join(os.homedir(), ".local/bin/claude");
const TOKEN_FILE = process.env.CLAUDE_TOKEN_FILE_PATH || path.join(os.homedir(), "claude-jobs/.oauth-token");
const SANDBOX = path.join(ROOT, "sandbox");
const LOGDIR = path.join(ROOT, "logs");
mkdirSync(SANDBOX, { recursive: true });
mkdirSync(LOGDIR, { recursive: true });

const MODELS = new Set(["haiku", "sonnet", "opus"]);
const WINDOW_CHARS = 4500; // 長い文書はこの字数ごとに分けてカードにする
const PARALLEL = 3;        // 同時に動かす claude の数
const decks = new Map(); // id -> deck(メモリのみ)

// ---------- 原文の区切り ----------
// 原文を「区切り」に分ける。各区切りは原文の [start,end) 範囲で、カード本文は原文をそのまま切り出す(改変ゼロ)
function segment(text) {
  const segs = [];
  const re = /[^\n]*\n?/g;
  let m;
  while ((m = re.exec(text)) && m[0].length) {
    const lineStart = m.index;
    const line = m[0];
    if (!line.trim()) { if (segs.length) segs[segs.length - 1].end = lineStart + line.length; continue; }
    if (line.length <= 140) { segs.push({ start: lineStart, end: lineStart + line.length }); continue; }
    // 長い行は文で切る
    const sre = /[^。！？!?]*(?:[。！？!?]+[」』）)]*|(?:\.\s+)|$)/g;
    let s, pos = 0;
    const pieces = [];
    while ((s = sre.exec(line)) && s[0].length) { pieces.push([pos, pos + s[0].length]); pos += s[0].length; }
    if (pos < line.length) pieces.push([pos, line.length]);
    // 短すぎる文は前とまとめる
    const merged = [];
    for (const p of pieces) {
      if (merged.length && (p[1] - p[0] < 25 || merged[merged.length - 1][1] - merged[merged.length - 1][0] < 25)) merged[merged.length - 1][1] = p[1];
      else merged.push([...p]);
    }
    for (const [a, b] of merged) segs.push({ start: lineStart + a, end: lineStart + b });
  }
  return segs.map((s, i) => ({ id: i + 1, ...s }));
}
const numbered = (deck, a = 1, b = deck.segs.length) => deck.segs.slice(a - 1, b).map((s) => `[${s.id}] ${deck.text.slice(s.start, s.end).replace(/\n+$/, "")}`).join("\n");
const sliceSegs = (deck, from, to) => deck.text.slice(deck.segs[from - 1].start, deck.segs[to - 1].end).replace(/\s+$/, "");

// ---------- プロンプト ----------
const SYSTEM = `あなたは「うなずきカード」の生成器です。
ユーザーは長い文章を、自分が責任を持って内容を把握・確認するために、カードを一枚ずつ読みます。
ユーザーは各カードに「うん」と頷く(理解・確認した)か、「ん？」と聞き返す(よくわからない)か、自由に質問します。
人と人の会話で相手が頷くまで次の話に進まないのと同じように、1枚には「1回頷ける」だけの内容を載せてください。
大事なのは「文字数を減らすこと」ではなく「読んだ瞬間にすっと理解できること」です。情報を詰め込んで圧縮するくらいなら、枚数(ステップ)を増やしてください。
文章は話し言葉に近い、主語と述語のそろった普通の文で書きます。体言止めの羅列・「→」「/」などの記号でのつなぎ・括弧書きの詰め込み・略語は避け、前のカードとのつながり(「次に」「そのため」「一方で」など)も言葉にしてください。
出力は必ず JSON Lines だけにしてください(1行に1つのJSONオブジェクト)。前置き・説明文・コードフェンスは一切書かないでください。日本語で書いてください。`;

// a〜b の区切りだけをカードにするプロンプト。長い文書は窓に分けて並行に作る(1回で全部やらせると途中を飛ばしやすい)
function splitPrompt(deck, a = 1, b = deck.segs.length, { fill = false, noSection = false } = {}) {
  const N = deck.segs.length;
  const purpose = deck.purpose ? `\nユーザーの目的: ${deck.purpose}\n` : "";
  const whole = a === 1 && b === N;
  const ctx = whole ? "" : `
これは長い文書(全${N}区切り)の一部です。今回カードにするのは区切り ${a}〜${b} だけです。[${a}] から始めて [${b}] まで、1つも飛ばさずにカバーしてください。
${a > 1 ? `\n参考: 文書の冒頭\n${deck.text.slice(0, 300)}\n\n参考: 直前の内容(カードにはしない)\n${numbered(deck, Math.max(1, a - 3), a - 1)}\n` : ""}`;
  const sectionRule = fill || noSection
    ? `- 話題の区切り(section)の行は出さない。`
    : `- 話題の区切り: 話題が切り替わるところ(章や大きなまとまりの始まり)では、その話題の最初のカードの直前に {"section":"予算について"} のような行を1つ出す。${a === 1 ? "文書の最初の話題にも出す。" : "直前の内容から話題が続いているなら、最初に section は出さない。"}section は「〜について」の形の短い名前(15字以内)。細かく出しすぎない(目安は数枚〜十数枚ごと。短い文書なら2〜5個)。話題の区切りの行には from/to を書かない。`;
  const common = `- 全ての区切りを番号順に、漏れなく重複なくカバーすること(前のカードの to + 1 が次のカードの from)。長くても途中を省略しない。参考文献や図表の説明も、内容をまとめた数枚のカードで必ずカバーする。
- 1枚 = 一度に「うん」と頷ける1つの意味のまとまり(1つの主張、1つの項目、1〜2個の数値)。迷ったら細かく分ける。数値・日付・固有名詞が密集しているところは特に細かく。見出しや前置きだけの区切りは次とまとめてよい。
${sectionRule}
- head は、そのカードで言っていることを一言で言った自然な短文(例:「開催は8月26日と27日の2日間です」)。単語の羅列にしない。原文にない事実を足さない。数値・日付・金額は原文の書き方のまま書く(「1,200,000円」を「120万円」にしない、年を省かない)。`;
  if (deck.mode === "explain") {
    return `以下は番号付きの区切りに分けた原文です。これを、ユーザーが順に頷きながら理解できるカード列に再構成してください。${purpose}
ルール:
${common}
- body は原文の内容を、初めて読む人がそのまま理解できるように省略せずに言い直した説明。1枚に入れる新しい情報は1〜2個まで。長さは内容に必要なだけでよいが、1枚が長くなりそうなら同じ区切りを複数のカードに分ける(同じ from/to のカードが続いてよい)。原文の情報は1つも落とさない(1つの区切りに日付が3つあれば3つとも、どれかのカードに必ず書く)。最後の区切りまで同じ丁寧さで続ける。
- 原文の数値・日付・固有名詞は変えずにそのまま書く。推測で補ったことは「(推測)」と明記。
- 各行の形式: {"from":開始番号,"to":終了番号,"head":"要旨の一文","body":"説明"}
${ctx}
原文:
${numbered(deck, a, b)}`;
  }
  return `以下は番号付きの区切りに分けた原文です。これを「うなずきカード」に分けてください。カード本文には原文がそのまま表示されるので、あなたは区切り方と見出しだけを決めます。${purpose}
ルール:
${common}
- check は、このカードでユーザーが特に確かめるべき点(数値・日付・人名・条件など)を短く。特になければ省略。
- カード1枚は原文1〜2区切りを基本にする(長い区切りはそれ1つで1枚)。
- check は、このカードでユーザーが特に確かめるべき点を、普通の文で短く(例:「日付が8月26日・27日で曜日も合っているか」)。特になければ省略。
- 各行の形式: {"from":開始番号,"to":終了番号,"head":"要旨の一文","check":"確認ポイント(省略可)"}
${ctx}
原文:
${numbered(deck, a, b)}`;
}

// 長い文書の「話題の区切り」は、文書全体を見る目次づくりの呼び出しで決める(窓ごとに決めると細かくなりすぎ、名前もぶれる)
function outlinePrompt(deck) {
  const N = deck.segs.length;
  return `以下は番号付きの区切りに分けた長い文書です。この文書を読み進めるときの「話題の区切り」を決めてください。
ルール:
- 話題の区切り = 章や大きなまとまりの始まり。文書全体で ${Math.max(3, Math.min(15, Math.round(N / 60)))} 個前後。細かい節ごとには区切らない。
- 最初の区切りは [1] から始める。区切りは番号順に出す。
- name は「〜について」の形の短い名前(15字以内)。同じような名前を繰り返さない。
- 各行の形式: {"section":"名前","from":その話題が始まる区切り番号}

原文:
${numbered(deck)}`;
}

function askPrompt(deck, { cardIndex, kind, question, cards, history }) {
  const cur = cards[cardIndex] || {};
  const list = cards.map((c, i) => `${i === cardIndex ? "▶" : " "} #${i + 1} ${c.head}${c.kind === "section" ? "【話題の区切り】" : c.kind !== "main" ? `(補足: ${c.kind})` : ""}`).join("\n");
  const hist = (history || []).slice(-8).map((h) => `- カード「${h.head}」で ${h.kind === "huh" ? "「ん？」" : `質問「${h.question}」`}`).join("\n");
  const curText = [cur.body, cur.source && cur.source !== cur.body ? `(原文) ${cur.source}` : ""].filter(Boolean).join("\n");
  const ask = kind === "huh"
    ? `ユーザーはこのカードに「ん？」と聞き返しました(内容がよくわからない・腑に落ちない)。このカードが何を言っているのかがわかるように、足りない前提や用語だけを補って説明してください。`
    : `ユーザーはこのカードを見ながら次のように質問しました: 「${question}」\nこの質問にだけ答えてください。`;
  return `ユーザーは下の文書をカードで読んでいる途中です。
${deck.purpose ? `ユーザーの目的: ${deck.purpose}\n` : ""}
# 文書(番号付き区切り)
${numbered(deck)}

# カード一覧(▶が今見ているカード)
${list}
${hist ? `\n# これまでの聞き返し・質問\n${hist}\n` : ""}
# 今見ているカード #${cardIndex + 1}「${cur.head}」
${curText}

# 依頼
${ask}
ルール:
- 「カード#5」のような番号でカードを指さない(ユーザーには番号が見えにくい)。
- 必要なカードだけを出す。ふつうは1〜2枚、多くても3枚。1枚目で答えそのものを言い、答えが1枚で済むならそれで終える。
- 聞かれていないことは書かない。「なお」「ちなみに」「ただし」で始まる補足、念のための注意、話を広げる豆知識、まとめや繰り返しのカードは出さない。
- 推測や一般論で話を膨らませない。文書から答えられるなら文書の内容だけで答える。文書に書かれていなくて答えられないときは、そのことを1文で言う(どうしても一般知識が必要な質問のときだけ、短く添える)。
- 短くするために文を圧縮しない。カードの中は主語と述語のそろった普通の文で書く。
- 文書の該当箇所があれば refs に区切り番号を入れる。
- 各行の形式: {"head":"要旨の一文","body":"説明","refs":[区切り番号...]}`;
}

// ---------- claude CLI 呼び出し(ストリーミングで JSONL を1行ずつ返す) ----------
const BIN_PATH = `/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin:${path.dirname(CLAUDE)}`; // pdftotext / pdftoppm(poppler)を探す
function runClaude({ prompt, model, onLine = () => {}, onDone, onError, signal, tools = "", system = SYSTEM }) {
  let token = "";
  try { token = readFileSync(TOKEN_FILE, "utf8").trim(); } catch {}
  const env = { HOME: os.homedir(), USER: os.userInfo().username, PATH: BIN_PATH, LANG: "ja_JP.UTF-8" };
  if (token) env.CLAUDE_CODE_OAUTH_TOKEN = token;
  const args = ["-p", "--model", model, "--effort", "low", "--tools", tools, ...(tools ? ["--allowedTools", tools] : []), "--setting-sources", "", "--strict-mcp-config",
    "--no-session-persistence", "--system-prompt", system, "--output-format", "stream-json", "--verbose", "--include-partial-messages"];
  const child = spawn(CLAUDE, args, { cwd: SANDBOX, env, stdio: ["pipe", "pipe", "pipe"] });
  child.stdin.end(prompt);
  signal?.addEventListener("abort", () => child.kill("SIGTERM"));
  let raw = "", text = "", full = "", stderr = "", resultErr = null, finished = false;
  const flushText = (final) => {
    let i;
    while ((i = text.indexOf("\n")) >= 0) { emit(text.slice(0, i)); text = text.slice(i + 1); }
    if (final && text.trim()) { emit(text); text = ""; }
  };
  const emit = (line) => {
    line = line.trim();
    if (!line.startsWith("{")) return;
    try { onLine(JSON.parse(line)); } catch { /* 壊れた行は捨てる */ }
  };
  child.stdout.on("data", (b) => {
    raw += b.toString("utf8");
    let i;
    while ((i = raw.indexOf("\n")) >= 0) {
      const l = raw.slice(0, i); raw = raw.slice(i + 1);
      let ev; try { ev = JSON.parse(l); } catch { continue; }
      if (ev.type === "stream_event" && ev.event?.type === "content_block_delta" && ev.event.delta?.type === "text_delta") {
        text += ev.event.delta.text; full += ev.event.delta.text; flushText(false);
      } else if (ev.type === "result") {
        if (ev.is_error) resultErr = ev.result || ev.subtype || "error";
      }
    }
  });
  child.stderr.on("data", (b) => { stderr += b; });
  child.on("close", (code) => {
    if (finished) return; finished = true;
    flushText(true);
    if (resultErr || (code !== 0 && !signal?.aborted)) onError(resultErr || stderr.slice(-500) || `claude exited ${code}`);
    else onDone(full);
  });
  child.on("error", (e) => { if (!finished) { finished = true; onError(String(e)); } });
  return child;
}

// ---------- HTTP ----------
function ndjson(res) {
  res.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-cache", "X-Accel-Buffering": "no" });
  return (obj) => res.write(JSON.stringify(obj) + "\n");
}
async function body(req) {
  let s = ""; for await (const c of req) s += c; return JSON.parse(s || "{}");
}
const log = (deckId, obj) => { try { appendFileSync(path.join(LOGDIR, `${deckId}.jsonl`), JSON.stringify({ t: new Date().toISOString(), ...obj }) + "\n"); } catch {} };

async function handleDeck(req, res) {
  const { text, mode = "verbatim", model = "sonnet", purpose = "" } = await body(req);
  if (!text || !text.trim()) { res.writeHead(400); return res.end("text is empty"); }
  const deck = { id: randomUUID(), text: text.replace(/\r\n/g, "\n"), mode: mode === "explain" ? "explain" : "verbatim", model: MODELS.has(model) ? model : "sonnet", purpose: String(purpose).slice(0, 500) };
  deck.segs = segment(deck.text);
  decks.set(deck.id, deck);
  log(deck.id, { ev: "deck", mode: deck.mode, model: deck.model, purpose: deck.purpose, text: deck.text, segs: deck.segs.length });
  const send = ndjson(res);
  send({ type: "meta", deckId: deck.id, segments: deck.segs.length, chars: deck.text.length });
  const ac = new AbortController();
  res.on("close", () => { if (!res.writableEnded) ac.abort(); });
  const N = deck.segs.length;
  const push = (from, to, extra) => {
    const source = sliceSegs(deck, from, to);
    const card = { kind: "main", from, to, head: extra.head || source.slice(0, 25), source,
      body: deck.mode === "explain" ? (extra.body || source) : source, check: extra.check || "", gap: !!extra.gap };
    send({ type: "card", card });
    log(deck.id, { ev: "card", card: { from, to, head: card.head, gap: card.gap } });
  };
  // 窓に分ける(1窓 ≒ 4500 字)
  const windows = [];
  for (let i = 0, a = 1, len = 0; i < N; i++) {
    len += deck.segs[i].end - deck.segs[i].start;
    if (len >= WINDOW_CHARS || i === N - 1) { windows.push([a, i + 1]); a = i + 2; len = 0; }
  }
  // 1つの範囲を生成するチャンネル(行が届くたびに溜め、読み手を起こす)
  const multi = windows.length > 1;
  let lastSection = "";
  // 目次(話題の区切り)。複数窓のときだけ、窓と並行して作る
  const outline = { items: [], done: !multi, wake: [] };
  const olWake = () => { const w = outline.wake; outline.wake = []; w.forEach((f) => f()); };
  if (multi) runClaude({ prompt: outlinePrompt(deck), model: deck.model, signal: ac.signal,
    onLine: (o) => { const f = parseInt(o.from); if (o.section && Number.isFinite(f)) { log(deck.id, { ev: "outline", o }); outline.items.push({ name: String(o.section).slice(0, 40), from: f }); olWake(); } },
    onDone: () => { outline.done = true; olWake(); }, onError: () => { outline.done = true; olWake(); } });
  let olEmitted = 0;
  // 区切り f のカードを出す前に、そこまでに始まる話題カードを出す(目次がまだ f の先まで届いていなければ待つ)
  const sectionsBefore = async (f) => {
    if (!multi) return;
    while (!outline.done && !outline.items.some((x) => x.from > f)) await new Promise((r) => outline.wake.push(r));
    const items = outline.items;
    while (olEmitted < items.length && items[olEmitted].from <= f) {
      const sec = items[olEmitted++].name;
      if (sec !== lastSection) send({ type: "card", card: { kind: "section", head: sec, body: "" } });
      lastSection = sec;
    }
  };
  const gen = (a, b, opts = {}) => {
    const ch = { items: [], done: false, error: null, wake: null };
    const notify = () => { const w = ch.wake; ch.wake = null; w?.(); };
    if (ac.signal.aborted) { ch.done = true; ch.error = "aborted"; return ch; } // 画面を閉じたら新しく起動しない
    runClaude({ prompt: splitPrompt(deck, a, b, { ...opts, noSection: multi }), model: deck.model, signal: ac.signal,
      onLine: (o) => { log(deck.id, { ev: "raw", a, b, o }); ch.items.push(o); notify(); },
      onDone: () => { ch.done = true; notify(); ch.onClose?.(); },
      onError: (e) => { ch.error = String(e); ch.done = true; notify(); ch.onClose?.(); } });
    return ch;
  };
  async function* drain(ch) {
    for (let i = 0; ; ) {
      if (i < ch.items.length) { yield ch.items[i++]; continue; }
      if (ch.done) return;
      await new Promise((r) => { ch.wake = r; });
    }
  }
  // 範囲 a〜b のカードを順番どおりに送る。飛ばされた範囲はもう一度だけ頼み直す
  async function emit(ch, a, b, retry) {
    let next = a;
    const cover = async (x, y) => {
      if (retry) await emit(gen(x, y, { fill: true }), x, y, false);
      else { await sectionsBefore(x); push(x, y, { head: "(LLM が飛ばした部分)", gap: true }); }
    };
    for await (const o of drain(ch)) {
      if (o.section) {
        const sec = String(o.section).slice(0, 40);
        if (sec !== lastSection) send({ type: "card", card: { kind: "section", head: sec, body: "" } });
        lastSection = sec; continue;
      }
      let from = parseInt(o.from), to = parseInt(o.to);
      if (!Number.isFinite(from) || !Number.isFinite(to)) continue;
      to = Math.min(to, b);
      // 噛み砕くモードでは、同じ区切りを複数カードに分けて説明してよい
      if (deck.mode === "explain" && from < next && from >= a && to >= from) { push(from, to, o); next = Math.max(next, to + 1); continue; }
      if (next > b || from > b) continue;
      if (from > next) await cover(next, from - 1);
      from = next; to = Math.max(to, from);
      await sectionsBefore(from);
      push(from, to, o);
      next = to + 1;
    }
    if (ch.error) throw new Error(ch.error);
    if (next <= b) await cover(next, b);
  }
  const t0 = Date.now();
  const chans = [];
  let started = 0, running = 0;
  const launch = () => {
    while (running < PARALLEL && started < windows.length) {
      const [a, b] = windows[started];
      const ch = gen(a, b);
      running++; ch.onClose = () => { running--; launch(); };
      chans[started++] = ch;
    }
  };
  launch();
  try {
    for (let w = 0; w < windows.length; w++) {
      while (!chans[w]) await new Promise((r) => setTimeout(r, 50));
      await emit(chans[w], ...windows[w], true);
    }
    send({ type: "done", ms: Date.now() - t0, windows: windows.length });
  } catch (e) {
    send({ type: "error", error: String(e.message || e) });
  }
  res.end();
}

async function handleAsk(req, res) {
  const b = await body(req);
  const deck = decks.get(b.deckId);
  if (!deck) { res.writeHead(404); return res.end("deck not found (サーバ再起動で消えた可能性)"); }
  const send = ndjson(res);
  const ac = new AbortController();
  res.on("close", () => { if (!res.writableEnded) ac.abort(); });
  log(deck.id, { ev: "ask", kind: b.kind, question: b.question, cardIndex: b.cardIndex });
  const t0 = Date.now();
  runClaude({
    prompt: askPrompt(deck, b), model: deck.model, signal: ac.signal,
    onLine: (o) => {
      if (!o.head && !o.body) return;
      const refs = Array.isArray(o.refs) ? o.refs.map(Number).filter((n) => n >= 1 && n <= deck.segs.length) : [];
      const source = refs.length ? [...new Set(refs)].sort((a, c) => a - c).map((n) => sliceSegs(deck, n, n)).join("\n…\n") : "";
      send({ type: "card", card: { kind: b.kind === "huh" ? "huh" : "answer", head: o.head || "", body: o.body || "", source, refs, question: b.question || "" } });
    },
    onDone: () => { send({ type: "done", ms: Date.now() - t0 }); res.end(); },
    onError: (e) => { send({ type: "error", error: String(e) }); res.end(); },
  });
}

// ---------- PDF からテキストを取り出す ----------
const run = (cmd, args) => new Promise((ok, ng) => execFile(cmd, args, { env: { PATH: BIN_PATH }, maxBuffer: 64 << 20 }, (e, out) => e ? ng(e) : ok(out)));
// pdftotext の出力は見た目の行末で改行されるので、段落の途中の改行をつなぐ
function unwrap(text) {
  const pages = text.split("\f").map((p) => p.replace(/\s+$/, "")).filter((p) => p.trim());
  const lines = pages.join("\n\n").split("\n");
  const lens = lines.map((l) => l.trim().length).filter((n) => n > 0).sort((a, b) => a - b);
  const wide = lens[Math.floor(lens.length * 0.9)] || 0; // ふつうの行幅(9割の行はこれ以下)
  const out = [];
  for (const line of lines) {
    const prev = out[out.length - 1];
    const t = line.trim();
    if (prev !== undefined && prev.trim() && t && prev.trim().length >= wide * 0.8
      && !/[。．.!?！？:：」』）)]$/.test(prev.trim()) && !/^([-・•●■□◆*]|\d+[.)．]|[（(]\d+[)）])/.test(t)) {
      const p = prev.replace(/\s+$/, "");
      if (/[A-Za-z]-$/.test(p)) out[out.length - 1] = p.slice(0, -1) + t;           // 英語のハイフン区切り
      else if (/[\u3000-\u9fff\uff00-\uffef]$/.test(p) || /^[\u3000-\u9fff\uff00-\uffef]/.test(t)) out[out.length - 1] = p + t; // 日本語は詰めてつなぐ
      else out[out.length - 1] = p + " " + t;
    } else out.push(line);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
const TRANSCRIBE_SYSTEM = `あなたは PDF の文字起こし係です。要約・言い換え・補足は一切せず、書かれている文字をそのまま書き起こします。
表は Markdown の表に、箇条書きは箇条書きにします。図の中の文字も読める範囲で書き起こします。ページの区切りには「--- p.N ---」の行を入れます。
前置きや説明は書かず、書き起こした本文だけを出力してください。`;
async function handleExtract(req, res) {
  const chunks = []; let size = 0;
  for await (const c of req) { size += c.length; if (size > 50 << 20) { res.writeHead(413); return res.end("PDF が大きすぎます(50MB まで)"); } chunks.push(c); }
  const buf = Buffer.concat(chunks);
  if (buf.subarray(0, 5).toString() !== "%PDF-") { res.writeHead(400); return res.end("PDF ではないようです"); }
  const dir = path.join(SANDBOX, "uploads"); mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${randomUUID()}.pdf`);
  writeFileSync(file, buf);
  const send = (o) => { res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" }); res.end(JSON.stringify(o)); };
  try {
    let pages = 0;
    try { pages = parseInt((await run("pdfinfo", [file])).match(/Pages:\s+(\d+)/)?.[1]) || 0; } catch {}
    let text = "";
    try { text = unwrap(await run("pdftotext", ["-enc", "UTF-8", file, "-"])); } catch (e) { console.error("pdftotext", e.message); }
    const visible = text.replace(/\s/g, "").length;
    if (visible >= Math.max(40, pages * 40)) return send({ text, pages, method: "pdftotext" });
    // 文字が取れない(画像だけの PDF など) → Claude に PDF を読ませて書き起こす
    if (pages > 60) return send({ error: `文字が取り出せない PDF で、ページ数(${pages})が多すぎます` });
    const t0 = Date.now();
    const full = await new Promise((ok, ng) => runClaude({
      prompt: `${file} を Read で全ページ読み、書かれている文字をすべて書き起こしてください。`, model: "sonnet",
      tools: "Read", system: TRANSCRIBE_SYSTEM, onDone: ok, onError: ng }));
    send({ text: full.trim(), pages, method: "claude", ms: Date.now() - t0 });
  } catch (e) {
    send({ error: String(e.message || e) });
  } finally { rmSync(file, { force: true }); }
}

http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://x");
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" });
      return res.end(readFileSync(path.join(ROOT, "public/index.html")));
    }
    if (req.method === "POST" && url.pathname === "/api/deck") return await handleDeck(req, res);
    if (req.method === "POST" && url.pathname === "/api/ask") return await handleAsk(req, res);
    if (req.method === "POST" && url.pathname === "/api/extract") return await handleExtract(req, res);
    res.writeHead(404); res.end("not found");
  } catch (e) {
    console.error(e);
    if (!res.headersSent) res.writeHead(500);
    res.end(String(e));
  }
}).listen(PORT, HOST, () => console.log(`unazuki on http://${HOST}:${PORT}`));
