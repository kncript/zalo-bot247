const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { Zalo, ThreadType, Reactions } = require("zca-js");

const PORT = process.env.PORT || 10000;
const PREFIX = "!";
const MAX_CONCURRENT_SENDS = 3;
const MIN_GAP_MS = 100;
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

// Hàng đợi gửi tin song song
const sendQueue = [];
let activeSends = 0;
let lastSendAt = 0;

// Chống trùng event msgId từ Zalo
const seenMessages = new Map();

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

async function reactToMessage(api, message, icon = Reactions?.LIKE ?? "/-strong") {
  if (authBlocked) return;
  if (typeof api.addReaction !== "function") return;

  const d = message?.data || {};
  if (!d.msgId || !d.cliMsgId) return;

  const destination = {
    data: {
      msgId: String(d.msgId),
      cliMsgId: String(d.cliMsgId),
    },
    threadId: getThreadId(message),
    type: getThreadType(message),
  };

  return enqueueSend(() => api.addReaction(icon, destination));
}

async function replyToMessage(api, message, text) {
  if (authBlocked) return;

  const threadId = getThreadId(message);
  const type = getThreadType(message);
  const quote = buildQuote(message);

  return enqueueSend(async () => {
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

async function searchSong(query) {
  const url = `https://itunes.apple.com/search?term=${encodeURIComponent(query)}&media=music&limit=1`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Search HTTP ${res.status}`);
  const data = await res.json();
  const track = data?.results?.[0];
  if (!track || !track.previewUrl) return null;

  return {
    title: track.trackName || query,
    artist: track.artistName || "Unknown",
    previewUrl: track.previewUrl,
  };
}

async function downloadToTemp(url, filename) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Download HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const filePath = path.join(os.tmpdir(), filename);
  fs.writeFileSync(filePath, buf);
  return filePath;
}

async function sendVoiceTrack(api, message, query) {
  if (authBlocked) return;

  const threadId = getThreadId(message);
  const type = getThreadType(message);
  const song = await searchSong(query);

  if (!song) {
    return replyToMessage(api, message, `Khong tim thay bai: ${query}`);
  }

  const safeName = `zalo_voice_${Date.now()}_${Math.random().toString(36).slice(2)}.m4a`;
  let filePath = null;

  try {
    filePath = await downloadToTemp(song.previewUrl, safeName);

    return await enqueueSend(async () => {
      if (typeof api.sendVoice === "function") {
        return await api.sendVoice({ voicePath: filePath, ttl: 0 }, threadId, type);
      }
      if (typeof api.sendAudio === "function") {
        return await api.sendAudio(filePath, threadId, type);
      }
      return await api.sendMessage(
        {
          msg: `${song.title} - ${song.artist}\n${song.previewUrl}`,
          quote: buildQuote(message),
        },
        threadId,
        type
      );
    });
  } finally {
    if (filePath && fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  }
}

function buildCommandReply(content) {
  const cmd = content.slice(PREFIX.length).trim().toLowerCase().split(/\s+/)[0];
  if (cmd === "ping") return "Pong.";
  if (cmd === "help") {
    return [
      "Danh sach lenh:",
      "!ping - Kiem tra bot",
      "!help - Xem tro giup",
      "!music <ten bai> - Tim nhac va gui ghi am",
      "!voice <ten bai> - Giong !music",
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
    const content = getContent(message);

    console.log("MSG_THREAD:", threadId, "TYPE:", getThreadType(message));

    if (!isThreadAllowed(threadId)) return;
    if (!content.startsWith(PREFIX)) return;

    const trimmed = content.slice(PREFIX.length).trim();
    const lower = trimmed.toLowerCase();

    if (lower.startsWith("music ") || lower.startsWith("voice ")) {
      const query = trimmed.split(/\s+/).slice(1).join(" ").trim();
      if (!query) {
        replyToMessage(api, message, "Nhap ten bai: !music <ten bai>").catch(() => {});
        return;
      }

      reactToMessage(api, message, Reactions?.LIKE ?? "/-strong").catch((err) => {
        console.error("Loi tha reaction:", err?.message || err);
      });

      sendVoiceTrack(api, message, query).catch((err) => {
        console.error("Loi gui ghi am:", err?.message || err);
        if (isAuthError(err)) {
          authBlocked = true;
          console.error("DUNG BOT KHAN CAP: Loi xac thuc khi gui ghi am.");
        }
      });
      return;
    }

    const replyText = buildCommandReply(content);
    if (!replyText) return;

    reactToMessage(api, message, Reactions?.LIKE ?? "/-strong").catch((err) => {
      console.error("Loi tha reaction:", err?.message || err);
    });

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
