const http = require("http");
const { Zalo, ThreadType, Reactions } = require("zca-js");

const PORT = process.env.PORT || 10000;
const PREFIX = "!";
const MAX_CONCURRENT_SENDS = 3;
const MIN_GAP_MS = 100;
const DEDUP_TTL_MS = 60000;
const MENU_TTL_MS = 120000; // 2 phút để chọn số
const SOUNDCLOUD_CLIENT_ID = process.env.SOUNDCLOUD_CLIENT_ID || "";
const SOUNDCLOUD_STREAM_PROXY = process.env.SOUNDCLOUD_STREAM_PROXY || ""; // tùy chọn: https://.../stream?url=
const FORCE_VOICE = process.env.FORCE_VOICE === "1";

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

// Phiên chọn bài theo từng người trong từng thread: `${threadId}:${senderId}` -> { expiresAt, items }
const pendingMenus = new Map();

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

function formatDuration(ms) {
  if (!ms || ms <= 0) return "?:??";
  const totalSec = Math.floor(ms / 1000);
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${min}:${String(sec).padStart(2, "0")}`;
}

async function searchSoundCloud(query, limit = 5) {
  if (!SOUNDCLOUD_CLIENT_ID) {
    throw new Error("Thieu SOUNDCLOUD_CLIENT_ID tren Render");
  }

  const url =
    `https://api-v2.soundcloud.com/search/tracks` +
    `?q=${encodeURIComponent(query)}&limit=${limit}&client_id=${encodeURIComponent(SOUNDCLOUD_CLIENT_ID)}`;

  const res = await fetch(url);
  if (!res.ok) throw new Error(`SC Search HTTP ${res.status}`);

  const data = await res.json();
  const tracks = Array.isArray(data?.collection) ? data.collection : [];

  return tracks.slice(0, limit).map((t) => {
    const transcodings = Array.isArray(t?.media?.transcodings) ? t.media.transcodings : [];
    const progressive = transcodings.find((x) => x?.format?.protocol === "progressive");
    const chosen = progressive || transcodings[0] || null;

    return {
      title: t?.title || "Unknown",
      artist: t?.user?.username || "Unknown",
      durationMs: t?.duration || 0,
      permalinkUrl: t?.permalink_url || "",
      transcodingUrl: chosen?.url || "",
      transcodings,
    };
  });
}

async function resolveProgressiveOrProxy(track) {
  if (SOUNDCLOUD_STREAM_PROXY && track.permalinkUrl) {
    return `${SOUNDCLOUD_STREAM_PROXY}${encodeURIComponent(track.permalinkUrl)}`;
  }

  const candidates = Array.isArray(track.transcodings) ? track.transcodings : [];
  const progressive = candidates.find((x) => x?.format?.protocol === "progressive");
  const chosen = progressive || (track.transcodingUrl ? { url: track.transcodingUrl } : null);

  if (!chosen?.url || !SOUNDCLOUD_CLIENT_ID) {
    return track.permalinkUrl;
  }

  const sep = chosen.url.includes("?") ? "&" : "?";
  const res = await fetch(`${chosen.url}${sep}client_id=${encodeURIComponent(SOUNDCLOUD_CLIENT_ID)}`);
  if (!res.ok) return track.permalinkUrl;

  const data = await res.json();
  return data?.url || track.permalinkUrl;
}

async function fetchAudioBuffer(url, maxBytes = 15 * 1024 * 1024) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`Audio HTTP ${res.status}`);

    const contentType = (res.headers.get("content-type") || "").toLowerCase();
    if (contentType.includes("mpegurl") || url.includes(".m3u8")) {
      throw new Error("Stream la HLS (.m3u8), bo qua sendVoice");
    }

    const len = Number(res.headers.get("content-length") || 0);
    if (len > maxBytes) throw new Error("File qua lon cho Render Free");

    const arr = await res.arrayBuffer();
    if (arr.byteLength === 0 || arr.byteLength > maxBytes) {
      throw new Error("Buffer rong hoac vuot gioi han");
    }
    return Buffer.from(arr);
  } finally {
    clearTimeout(timer);
  }
}

async function sendSoundCloudMenu(api, message, query) {
  const threadId = getThreadId(message);
  const senderId = getSenderId(message);
  const key = `${threadId}:${senderId}`;

  const tracks = await searchSoundCloud(query, 5);
  if (tracks.length === 0) {
    return replyToMessage(api, message, `Khong tim thay tren SoundCloud: ${query}`);
  }

  pendingMenus.set(key, {
    expiresAt: Date.now() + MENU_TTL_MS,
    items: tracks,
  });

  const lines = [
    `Ket qua SoundCloud cho "${query}":`,
    ...tracks.map(
      (t, i) => `${i + 1}. ${t.title} - ${t.artist} (${formatDuration(t.durationMs)})`
    ),
    "Nhan so (1-5) de phat (het han sau 2 phut).",
  ];

  return replyToMessage(api, message, lines.join("\n"));
}

async function playTrackBySelection(api, message, track) {
  if (authBlocked) return;

  const threadId = getThreadId(message);
  const type = getThreadType(message);
  const quote = buildQuote(message);
  const streamUrl = await resolveProgressiveOrProxy(track);

  const canTryVoice =
    FORCE_VOICE &&
    typeof api.sendVoice === "function" &&
    typeof streamUrl === "string" &&
    streamUrl.startsWith("http") &&
    !streamUrl.includes("soundcloud.com/") &&
    !streamUrl.includes(".m3u8");

  console.log("VOICE_DEBUG:", {
    FORCE_VOICE,
    hasSendVoice: typeof api.sendVoice === "function",
    streamUrl,
    canTryVoice,
  });

  let voiceSent = false;

  if (canTryVoice) {
    try {
      const audioBuf = await fetchAudioBuffer(streamUrl);
      await enqueueSend(async () => {
        const payloads = [
          { voice: audioBuf },
          { audio: audioBuf },
          { voiceUrl: streamUrl },
        ];
        let lastErr;
        for (const p of payloads) {
          try {
            await api.sendVoice(p, threadId, type);
            voiceSent = true;
            return;
          } catch (e) {
            lastErr = e;
          }
        }
        throw lastErr || new Error("sendVoice that bai");
      });
    } catch (err) {
      console.error("Loi voice mobile (fallback link):", err?.message || err);
    }
  }

  if (!voiceSent) {
    await enqueueSend(() =>
      api.sendMessage(
        {
          msg: `Dang phat (link): ${track.title} - ${track.artist}\n${track.permalinkUrl || streamUrl}`,
          quote,
        },
        threadId,
        type
      )
    );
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
      "!music <ten bai> - Do SoundCloud & hien menu chon so",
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
    const senderId = getSenderId(message);
    const content = getContent(message);

    console.log("MSG_THREAD:", threadId, "TYPE:", getThreadType(message));

    if (!isThreadAllowed(threadId)) return;

    // 1. Nếu người dùng đang có menu chờ và nhắn đúng số (1..N) -> phát bài đó
    const menuKey = `${threadId}:${senderId}`;
    const menu = pendingMenus.get(menuKey);
    if (menu && menu.expiresAt > Date.now() && /^[1-9]\d*$/.test(content)) {
      const idx = Number(content) - 1;
      if (idx >= 0 && idx < menu.items.length) {
        pendingMenus.delete(menuKey);
        const chosen = menu.items[idx];

        reactToMessage(api, message, Reactions?.LIKE ?? "/-strong").catch((err) => {
          console.error("Loi tha reaction:", err?.message || err);
        });

        playTrackBySelection(api, message, chosen).catch((err) => {
          console.error("Loi phat nhac:", err?.message || err);
          if (isAuthError(err)) {
            authBlocked = true;
            console.error("DUNG BOT KHAN CAP: Loi xac thuc khi phat nhac.");
          }
        });
        return;
      }
    }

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

      sendSoundCloudMenu(api, message, query).catch((err) => {
        console.error("Loi tim SoundCloud:", err?.message || err);
        replyToMessage(api, message, `Loi tim SoundCloud: ${err?.message || err}`).catch(() => {});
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
