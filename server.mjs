// うなずきカード — 長文を「頷ける単位」のカードにして一枚ずつ読むための実験サーバ
// LLM 呼び出しは Claude Code CLI (`claude -p`) を子プロセスで起動する(サブスクリプション内で動く)
import http from "node:http";
import { spawn } from "node:child_process";
import { readFileSync, mkdirSync, appendFileSync } from "node:fs";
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
const numbered = (deck) => deck.segs.map((s) => `[${s.id}] ${deck.text.slice(s.start, s.end).replace(/\n+$/, "")}`).join("\n");
const sliceSegs = (deck, from, to) => deck.text.slice(deck.segs[from - 1].start, deck.segs[to - 1].end).replace(/\s+$/, "");

// ---------- プロンプト ----------
const SYSTEM = `あなたは「うなずきカード」の生成器です。
ユーザーは長い文章を、自分が責任を持って内容を把握・確認するために、カードを一枚ずつ読みます。
ユーザーは各カードに「うん」と頷く(理解・確認した)か、「ん？」と聞き返す(よくわからない)か、自由に質問します。
人と人の会話で相手が頷くまで次の話に進まないのと同じように、1枚には「1回頷ける」だけの内容を載せてください。
大事なのは「文字数を減らすこと」ではなく「読んだ瞬間にすっと理解できること」です。情報を詰め込んで圧縮するくらいなら、枚数(ステップ)を増やしてください。
文章は話し言葉に近い、主語と述語のそろった普通の文で書きます。体言止めの羅列・「→」「/」などの記号でのつなぎ・括弧書きの詰め込み・略語は避け、前のカードとのつながり(「次に」「そのため」「一方で」など)も言葉にしてください。
出力は必ず JSON Lines だけにしてください(1行に1つのJSONオブジェクト)。前置き・説明文・コードフェンスは一切書かないでください。日本語で書いてください。`;

function splitPrompt(deck) {
  const purpose = deck.purpose ? `\nユーザーの目的: ${deck.purpose}\n` : "";
  const common = `- 全ての区切りを番号順に、漏れなく重複なくカバーすること(前のカードの to + 1 が次のカードの from)。
- 1枚 = 一度に「うん」と頷ける1つの意味のまとまり(1つの主張、1つの項目、1〜2個の数値)。迷ったら細かく分ける。数値・日付・固有名詞が密集しているところは特に細かく。見出しや前置きだけの区切りは次とまとめてよい。
- 話題の区切り: 話題が切り替わるところ(章や大きなまとまりの始まり)では、その話題の最初のカードの直前に {"section":"予算について"} のような行を1つ出す。文書の最初の話題にも出す。section は「〜について」の形の短い名前(15字以内)。細かく出しすぎない(目安は数枚〜十数枚ごと。短い文書なら2〜5個)。話題の区切りの行には from/to を書かない。
- head は、そのカードで言っていることを一言で言った自然な短文(例:「開催は8月26日と27日の2日間です」)。単語の羅列にしない。原文にない事実を足さない。数値・日付・金額は原文の書き方のまま書く(「1,200,000円」を「120万円」にしない、年を省かない)。`;
  if (deck.mode === "explain") {
    return `以下は番号付きの区切りに分けた原文です。これを、ユーザーが順に頷きながら理解できるカード列に再構成してください。${purpose}
ルール:
${common}
- body は原文の内容を、初めて読む人がそのまま理解できるように省略せずに言い直した説明。1枚に入れる新しい情報は1〜2個まで。長さは内容に必要なだけでよいが、1枚が長くなりそうなら同じ区切りを複数のカードに分ける(同じ from/to のカードが続いてよい)。原文の情報は1つも落とさない(1つの区切りに日付が3つあれば3つとも、どれかのカードに必ず書く)。最後の区切りまで同じ丁寧さで続ける。
- 原文の数値・日付・固有名詞は変えずにそのまま書く。推測で補ったことは「(推測)」と明記。
- 各行の形式: {"from":開始番号,"to":終了番号,"head":"要旨の一文","body":"説明"}

原文:
${numbered(deck)}`;
  }
  return `以下は番号付きの区切りに分けた原文です。これを「うなずきカード」に分けてください。カード本文には原文がそのまま表示されるので、あなたは区切り方と見出しだけを決めます。${purpose}
ルール:
${common}
- check は、このカードでユーザーが特に確かめるべき点(数値・日付・人名・条件など)を短く。特になければ省略。
- カード1枚は原文1〜2区切りを基本にする(長い区切りはそれ1つで1枚)。
- check は、このカードでユーザーが特に確かめるべき点を、普通の文で短く(例:「日付が8月26日・27日で曜日も合っているか」)。特になければ省略。
- 各行の形式: {"from":開始番号,"to":終了番号,"head":"要旨の一文","check":"確認ポイント(省略可)"}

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
function runClaude({ prompt, model, onLine, onDone, onError, signal }) {
  let token = "";
  try { token = readFileSync(TOKEN_FILE, "utf8").trim(); } catch {}
  const env = { HOME: os.homedir(), USER: os.userInfo().username, PATH: `/usr/bin:/bin:${path.dirname(CLAUDE)}`, LANG: "ja_JP.UTF-8" };
  if (token) env.CLAUDE_CODE_OAUTH_TOKEN = token;
  const args = ["-p", "--model", model, "--effort", "low", "--tools", "", "--setting-sources", "", "--strict-mcp-config",
    "--no-session-persistence", "--system-prompt", SYSTEM, "--output-format", "stream-json", "--verbose", "--include-partial-messages"];
  const child = spawn(CLAUDE, args, { cwd: SANDBOX, env, stdio: ["pipe", "pipe", "pipe"] });
  child.stdin.end(prompt);
  signal?.addEventListener("abort", () => child.kill("SIGTERM"));
  let raw = "", text = "", stderr = "", resultErr = null, finished = false;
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
        text += ev.event.delta.text; flushText(false);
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
    else onDone();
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
  let next = 1; // 次にカバーすべき区切り番号
  const N = deck.segs.length;
  const push = (from, to, extra) => {
    const source = sliceSegs(deck, from, to);
    const card = { kind: "main", from, to, head: extra.head || source.slice(0, 25), source,
      body: deck.mode === "explain" ? (extra.body || source) : source, check: extra.check || "", gap: !!extra.gap };
    send({ type: "card", card });
    log(deck.id, { ev: "card", card: { from, to, head: card.head } });
  };
  const t0 = Date.now();
  runClaude({
    prompt: splitPrompt(deck), model: deck.model, signal: ac.signal,
    onLine: (o) => {
      log(deck.id, { ev: "raw", o });
      if (o.section) { send({ type: "card", card: { kind: "section", head: String(o.section).slice(0, 40), body: "" } }); return; }
      let from = parseInt(o.from), to = parseInt(o.to);
      if (!Number.isFinite(from) || !Number.isFinite(to)) return;
      // 噛み砕くモードでは、同じ区切りを複数カードに分けて説明してよい
      if (deck.mode === "explain" && from < next && from >= 1 && from <= N && to >= from) { push(from, Math.min(to, N), o); next = Math.max(next, Math.min(to, N) + 1); return; }
      if (next > N) return;
      if (from > next) push(next, Math.min(from - 1, N), { head: "(LLM が飛ばした部分)", gap: true }); // 漏れは補う
      from = next; to = Math.min(Math.max(to, from), N);
      push(from, to, o);
      next = to + 1;
    },
    onDone: () => { if (next <= N) push(next, N, { head: "(残りの部分)", gap: true }); send({ type: "done", ms: Date.now() - t0 }); res.end(); },
    onError: (e) => { send({ type: "error", error: String(e) }); res.end(); },
  });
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

http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://x");
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" });
      return res.end(readFileSync(path.join(ROOT, "public/index.html")));
    }
    if (req.method === "POST" && url.pathname === "/api/deck") return await handleDeck(req, res);
    if (req.method === "POST" && url.pathname === "/api/ask") return await handleAsk(req, res);
    res.writeHead(404); res.end("not found");
  } catch (e) {
    console.error(e);
    if (!res.headersSent) res.writeHead(500);
    res.end(String(e));
  }
}).listen(PORT, HOST, () => console.log(`unazuki on http://${HOST}:${PORT}`));
