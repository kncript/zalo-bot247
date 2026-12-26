const http = require("http");
const { Zalo, ThreadType } = require("zca-js");

const PORT = process.env.PORT || 10000;
const PREFIX = "!";
const COOLDOWN_MS = 15000;
const MAX_PER_HOUR = 20;
const MAX_CONCURRENT_SENDS = 2;
const MIN_GAP_MS = 600;
const DEDUP_TTL_MS = 60000;

const ALLOWED_THREADS = (process.env.ALLOWED_THREADS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

// HTTP server giữ port mở cho Render Web Service & UptimeRobot
const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("OK");
});

server.listen(PORT, () => {
  console.log(`Web server dang chay tai cong ${PORT}`);
});

let apiRef = null;
let authBlocked = false;

// Hàng đợi gửi tin có giới hạn đồng thời (không khóa toàn cục 1 người/lúc)
const sendQueue = [];
let activeSends = 0;
let lastSendAt = 0;

// Chống trùng message tạm thời
const seenMessages = new Map();

// Cooldown & rate-limit theo từng người trong từng thread
const userCooldown = new Map();
const userHourlyHits = new Map();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function enqueueSend(task) {
  return new Promise((resolve, reject) => {
    sendQueue.push({ task, resolve, reject });
    drainQueue();
  });
}

async function drainQueue() {
  if (activeSends >= MAX_CONCURRENT_SENDS || sendQueue.length === 0) return;

  const { task, resolve, reject } = sendQueue.shift();
  activeSends++;

  try {
    const now = Date.now();
    const wait = Math.max(0, MIN_GAP_MS - (now - lastSendAt));
    if (wait > 0) await sleep(wait);
    lastSendAt = Date.now();

    const result = await task();
    resolve(result);
  } catch (err) {
    reject(err);
  } finally {
    activeSends--;
    drainQueue();
  }
}

function isAuthError(err) {
  const msg = String(err?.message || err || "").toLowerCase();
  return (
    msg.includes("cookie") ||
    msg.includes("imei") ||
    msg.includes("unauthenticated") ||
    msg.includes("unauthorized") ||
    msg.includes("401") ||
    msg.includes("403") ||
    msg.includes("login")
  );
}

function getThreadId(message) {
  return String(
    message?.threadId ??
      message?.data?.idTo ??
      message?.data?.uidFrom ??
      ""
  );
}

function getSenderId(message) {
  return String(
    message?.data?.uidFrom ??
      message?.senderId ??
      message?.authorId ??
      ""
  );
}

function getThreadType(message) {
  if (message?.type !== undefined && message?.type !== null) {
    return message.type;
  }
  return ThreadType?.Group ?? 1;
}

function getContent(message) {
  const raw = message?.data?.content;
  if (typeof raw === "string") return raw.trim();
  if (raw && typeof raw.title === "string") return raw.title.trim();
  return "";
}

function getMsgKey(message) {
  const d = message?.data || {};
  const id = d.msgId || d.cliMsgId || "";
  if (id) return `${getThreadId(message)}:${id}`;
  return `${getThreadId(message)}:${getSenderId(message)}:${d.ts || ""}:${getContent(message)}`;
}

function isDuplicate(message) {
  const now = Date.now();
  for (const [k, exp] of seenMessages.entries()) {
    if (exp <= now) seenMessages.delete(k);
  }
  const key = getMsgKey(message);
  if (seenMessages.has(key)) return true;
  seenMessages.set(key, now + DEDUP_TTL_MS);
  return false;
}

function isThreadAllowed(threadId) {
  if (ALLOWED_THREADS.length === 0) return true;
  return ALLOWED_THREADS.includes(String(threadId));
}

function checkRateLimit(threadId, senderId) {
  const now = Date.now();
  const key = `${threadId}:${senderId}`;

  const lastCd = userCooldown.get(key) || 0;
  if (now - lastCd < COOLDOWN_MS) {
    return false;
  }

  const windowStart = now - 3600 * 1000;
  const hits = (userHourlyHits.get(key) || []).filter((t) => t > windowStart);
  if (hits.length >= MAX_PER_HOUR) {
    userHourlyHits.set(key, hits);
    return false;
  }

  hits.push(now);
  userHourlyHits.set(key, hits);
  userCooldown.set(key, now);
  return true;
}

function buildQuote(message) {
  const d = message?.data || {};
  if (!d.msgId && !d.cliMsgId) return undefined;
  return {
    content: getContent(message),
    msgId: d.msgId,
    cliMsgId: d.cliMsgId,
    uidFrom: d.uidFrom,
    ts: d.ts,
    msgType: d.msgType,
    propertyExt: d.propertyExt,
  };
}

async function replyToMessage(api, message, text) {
  if (authBlocked) return;

  const threadId = getThreadId(message);
  const type = getThreadType(message);
  const quote = buildQuote(message);

  return enqueueSend(async () => {
    // Ưu tiên quote/reply đúng tin nhắn; fallback nếu bản zca-js dùng chữ ký khác
    try {
      if (typeof api.reply === "function") {
        return await api.reply(text, message, threadId, type);
      }
      if (quote) {
        return await api.sendMessage({ msg: text, quote }, threadId, type);
      }
      return await api.sendMessage(text, threadId, type);
    } catch (err) {
      if (quote) {
        return await api.sendMessage(text, threadId, type);
      }
      throw err;
    }
  });
}

function buildCommandReply(content) {
  const cmd = content.slice(PREFIX.length).trim().toLowerCase().split(/\s+/)[0];
  if (cmd === "ping") return "Pong.";
  if (cmd === "help") {
    return [
      "Danh sach lenh:",
      "!ping - Kiem tra bot",
      "!help - Xem tro giup",
    ].join("\n");
  }
  return null;
}

function parseEnvCookie() {
  const raw = process.env.ZALO_COOKIE;
  if (!raw) throw new Error("Thieu ZALO_COOKIE");
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error("ZALO_COOKIE phai la mang JSON");
  }
  return { cookies: parsed };
}

async function startBot() {
  const imei = process.env.ZALO_IMEI;
  const userAgent = process.env.ZALO_USER_AGENT;

  if (!imei || !userAgent) {
    console.error("Thieu ZALO_IMEI hoac ZALO_USER_AGENT");
    process.exit(1);
  }

  let cookiePayload;
  try {
    cookiePayload = parseEnvCookie();
  } catch (err) {
    console.error("Loi ZALO_COOKIE:", err.message);
    process.exit(1);
  }

  const zalo = new Zalo({
    selfListen: false,
    checkUpdate: false,
    logging: false,
  });

  let api;
  try {
    api = await zalo.login({
      cookie: cookiePayload.cookies,
      imei,
      userAgent,
    });
  } catch (err) {
    console.error("Loi dang nhap:", err?.message || err);
    if (isAuthError(err)) {
      authBlocked = true;
      console.error("DUNG BOT KHAN CAP: Loi xac thuc.");
    }
    process.exit(1);
  }

  apiRef = api;
  console.log("Dang nhap Zalo thanh cong.");

  api.listener.on("message", (message) => {
    if (authBlocked) return;
    if (!message || message.isSelf) return;
    if (isDuplicate(message)) return;

    const threadId = getThreadId(message);
    const senderId = getSenderId(message);
    const content = getContent(message);

    console.log("MSG_THREAD:", threadId, "TYPE:", getThreadType(message));

    if (!isThreadAllowed(threadId)) return;
    if (!content.startsWith(PREFIX)) return;

    const replyText = buildCommandReply(content);
    if (!replyText) return;

    if (!checkRateLimit(threadId, senderId)) return;

    replyToMessage(api, message, replyText).catch((err) => {
      console.error("Loi gui tin:", err?.message || err);
      if (isAuthError(err)) {
        authBlocked = true;
        console.error("DUNG BOT KHAN CAP: Loi xac thuc khi gui tin.");
      }
    });
  });

  api.listener.on("error", (err) => {
    const msg = String(err?.message || err || "");
    console.error("ERROR", msg);
    if (msg.includes("Another connection is opened")) {
      authBlocked = true;
      console.error("DUNG BOT KHAN CAP: Xung dot ket noi Zalo.");
    }
  });

  api.listener.start();
}

startBot().catch((err) => {
  console.error("Loi khoi tao:", err?.message || err);
  process.exit(1);
});
