const express = require("express");
const { Zalo } = require("zca-js");

const app = express();
const PORT = process.env.PORT || 3000;

let botStatus = "starting";
let authBlocked = false;

app.get("/", (req, res) => {
  res.status(authBlocked ? 503 : 200).send(`Bot status: ${botStatus}`);
});

app.listen(PORT, () => {
  console.log(`Web server dang chay tai cong ${PORT}`);
});

function parseCookie(raw) {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch (err) {
    console.error("ZALO_COOKIE khong phai JSON hop le:", err.message);
    return null;
  }
}

const cookie = parseCookie(process.env.ZALO_COOKIE);
const imei = process.env.ZALO_IMEI;
const userAgent = process.env.ZALO_USER_AGENT;

const ALLOWED_THREADS = (process.env.ALLOWED_THREADS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const PREFIX = "!";
const COOLDOWN_MS = 15000;
const MAX_REPLIES_PER_HOUR = 20;
const MIN_DELAY_MS = 1800;
const MAX_DELAY_MS = 4200;

const lastReplyAt = new Map();
const replyTimestamps = [];
const processedMsgIds = new Set();
let isSending = false;
let authFailCount = 0;

function isAuthError(err) {
  const msg = String(err?.message || err || "").toLowerCase();
  return [
    "cookie",
    "auth",
    "login",
    "expired",
    "checkpoint",
    "unauthorize",
    "session",
    "401",
    "403"
  ].some((k) => msg.includes(k));
}

function stopBotSafely(api, reason) {
  if (authBlocked) return;
  authBlocked = true;
  botStatus = `stopped: ${reason}`;
  console.error("DUNG BOT KHAN CAP:", reason);
  try {
    api?.listener?.stop?.();
  } catch (_) {}
}

function randomDelay() {
  return Math.floor(Math.random() * (MAX_DELAY_MS - MIN_DELAY_MS + 1)) + MIN_DELAY_MS;
}

function canReply(threadId) {
  if (authBlocked) return false;
  const now = Date.now();

  if (ALLOWED_THREADS.length > 0 && !ALLOWED_THREADS.includes(String(threadId))) {
    return false;
  }

  const prev = lastReplyAt.get(threadId) || 0;
  if (now - prev < COOLDOWN_MS) return false;

  while (replyTimestamps.length > 0 && now - replyTimestamps[0] > 3600000) {
    replyTimestamps.shift();
  }
  if (replyTimestamps.length >= MAX_REPLIES_PER_HOUR) return false;

  return true;
}

async function startBot() {
  if (!cookie || !imei || !userAgent) {
    botStatus = "missing_env";
    console.error("Thieu ZALO_COOKIE, ZALO_IMEI hoac ZALO_USER_AGENT.");
    return;
  }

  const zalo = new Zalo({
    selfListen: false,
    checkUpdate: false
  });

  try {
    const api = await zalo.login({ cookie, imei, userAgent });
    botStatus = "online";
    console.log("Dang nhap Zalo thanh cong.");

    api.listener.on("message", async (message) => {
      console.log("MSG_THREAD:", message.threadId, "TYPE:", message.type);
      if (authBlocked) return;

      const msgId = message?.data?.msgId;
      if (msgId) {
        if (processedMsgIds.has(msgId)) return;
        processedMsgIds.add(msgId);
        if (processedMsgIds.size > 500) {
          const first = processedMsgIds.values().next().value;
          processedMsgIds.delete(first);
        }
      }

      const rawContent = message?.data?.content;
      if (typeof rawContent !== "string") return;
      const text = rawContent.trim();
      if (!text.startsWith(PREFIX)) return;

      const threadId = message.threadId;
      if (!canReply(threadId) || isSending) return;

      const cmd = text.slice(PREFIX.length).toLowerCase();
      let reply = null;
      if (cmd === "ping") reply = "Pong.";
      if (cmd === "help") reply = "Lenh ho tro: !ping, !help";
      if (!reply) return;

      isSending = true;
      try {
        await new Promise((r) => setTimeout(r, randomDelay()));
        await api.sendMessage({ msg: reply }, threadId, message.type);

        authFailCount = 0;
        const now = Date.now();
        lastReplyAt.set(threadId, now);
        replyTimestamps.push(now);
      } catch (sendErr) {
        console.error("Loi gui tin:", sendErr?.message || sendErr);
        if (isAuthError(sendErr)) {
          authFailCount += 1;
          if (authFailCount >= 2) {
            stopBotSafely(api, "auth_or_checkpoint_on_send");
          }
        }
      } finally {
        isSending = false;
      }
    });

    if (typeof api.listener.on === "function") {
      api.listener.on("error", (err) => {
        console.error("Listener error:", err?.message || err);
        if (isAuthError(err)) {
          stopBotSafely(api, "listener_auth_error");
        }
      });
    }

    api.listener.start();
  } catch (err) {
    console.error("Loi dang nhap:", err?.message || err);
    if (isAuthError(err)) {
      stopBotSafely(null, "login_failed");
    } else {
      botStatus = "login_error";
    }
  }
}

startBot();
