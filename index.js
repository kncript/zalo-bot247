import http from "http";
import os from "os";
import { Zalo } from "zca-js";

const PORT = Number(process.env.PORT || 10000);
const FORCE_VOICE = process.env.FORCE_VOICE === "1" || process.env.FORCE_VOICE === "true";
const SOUNDCLOUD_CLIENT_ID = process.env.SOUNDCLOUD_CLIENT_ID || "";
const ALLOWED_THREADS = (process.env.ALLOWED_THREADS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const STARTED_AT = Date.now();
const pendingSelections = new Map();

http
  .createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("OK");
  })
  .listen(PORT, () => {
    console.log(`Web server dang chay tai cong ${PORT}`);
  });

function isAllowedThread(threadId) {
  if (ALLOWED_THREADS.length === 0) return true;
  return ALLOWED_THREADS.includes(String(threadId));
}

function isHlsUrl(url) {
  return typeof url === "string" && (url.includes(".m3u8") || url.includes("playlist.m3u8"));
}

function isDirectAudioUrl(url) {
  if (typeof url !== "string" || !url.startsWith("http")) return false;
  if (isHlsUrl(url)) return false;
  if (url.includes("soundcloud.com/") && !url.includes("media.soundcloud.com")) return false;
  return true;
}

function extractThreadId(msg) {
  return String(msg?.threadId || msg?.data?.idTo || msg?.data?.uidFrom || "").trim();
}

function extractContent(msg) {
  const raw = msg?.data?.content;
  if (typeof raw === "string") return raw.trim();
  if (raw && typeof raw === "object") {
    return String(raw.title || raw.text || raw.msg || "").trim();
  }
  return "";
}

function formatUptime(ms) {
  const sec = Math.floor(ms / 1000);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return `${h}h ${m}m ${s}s`;
}

async function sendMessageSafe(api, threadId, msg, threadType) {
  if (typeof api.sendMessage !== "function") {
    console.error("sendMessage khong ton tai tren api");
    return;
  }
  try {
    return await api.sendMessage(msg, threadId, threadType);
  } catch (err1) {
    try {
      return await api.sendMessage(msg, threadId);
    } catch (err2) {
      console.error("sendMessage loi:", err1?.message || err1, "|", err2?.message || err2);
    }
  }
}

async function sendVoiceSafe(api, threadId, streamUrl, threadType) {
  if (typeof api.sendVoice !== "function") {
    throw new Error("zca-js khong ho tro sendVoice");
  }
  try {
    return await api.sendVoice({ threadId, voiceUrl: streamUrl }, threadType);
  } catch (_) {
    try {
      return await api.sendVoice({ threadId, voiceUrl: streamUrl });
    } catch (_) {
      return await api.sendVoice(streamUrl, threadId);
    }
  }
}

async function sendMp3FileSafe(api, threadId, track, streamUrl, threadType) {
  const safeName = `${(track?.title || "audio").replace(/[\\/:*?"<>|]/g, "_")}.mp3`;

  if (typeof api.sendFile === "function") {
    try {
      return await api.sendFile({ threadId, fileUrl: streamUrl, fileName: safeName }, threadType);
    } catch (_) {
      try {
        return await api.sendFile({ threadId, fileUrl: streamUrl, fileName: safeName });
      } catch (_) {
        return await api.sendFile(threadId, streamUrl, safeName);
      }
    }
  }

  if (typeof api.sendAttachment === "function") {
    return api.sendAttachment({ threadId, url: streamUrl, fileName: safeName });
  }

  throw new Error("Ban zca-js hien tai khong co ham gui file MP3");
}

async function searchSoundCloud(query) {
  if (!SOUNDCLOUD_CLIENT_ID) {
    throw new Error("Thieu SOUNDCLOUD_CLIENT_ID");
  }
  const url = `https://api-v2.soundcloud.com/search/tracks?q=${encodeURIComponent(query)}&client_id=${encodeURIComponent(SOUNDCLOUD_CLIENT_ID)}&limit=15`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`SoundCloud search loi: ${res.status}`);
  }
  const data = await res.json();
  const tracks = Array.isArray(data?.collection) ? data.collection : [];

  const hasProgressive = (t) =>
    Array.isArray(t?.media?.transcodings) &&
    t.media.transcodings.some((x) => x?.format?.protocol === "progressive");

  return [...tracks]
    .sort((a, b) => Number(hasProgressive(b)) - Number(hasProgressive(a)))
    .slice(0, 5);
}

async function resolveStreamUrl(track) {
  const transcodings = Array.isArray(track?.media?.transcodings) ? track.media.transcodings : [];
  const chosen =
    transcodings.find((t) => t?.format?.protocol === "progressive") || transcodings[0];

  if (!chosen?.url) return null;

  const sep = chosen.url.includes("?") ? "&" : "?";
  const resolveUrl = `${chosen.url}${sep}client_id=${encodeURIComponent(SOUNDCLOUD_CLIENT_ID)}`;
  const res = await fetch(resolveUrl);
  if (!res.ok) return null;
  const json = await res.json();
  return json?.url || null;
}

async function deliverTrack(api, threadId, track, threadType) {
  const streamUrl = await resolveStreamUrl(track);
  const canTryVoice = FORCE_VOICE && typeof api.sendVoice === "function" && isDirectAudioUrl(streamUrl);

  console.log("VOICE_DEBUG:", {
    FORCE_VOICE,
    hasSendVoice: typeof api.sendVoice === "function",
    streamUrl,
    canTryVoice,
  });

  if (canTryVoice) {
    try {
      await sendVoiceSafe(api, threadId, streamUrl, threadType);
      return;
    } catch (err) {
      console.log("sendVoice loi, thu gui MP3:", err?.message || err);
    }
  }

  if (isDirectAudioUrl(streamUrl)) {
    try {
      await sendMp3FileSafe(api, threadId, track, streamUrl, threadType);
      return;
    } catch (err) {
      console.log("sendMp3 loi:", err?.message || err);
    }
  }

  await sendMessageSafe(
    api,
    threadId,
    `Bài "${track?.title || "Unknown"}" chỉ có luồng HLS (.m3u8), chưa có file MP3 trực tiếp nên không gửi ghi âm/MP3 được.`,
    threadType
  );
}

async function main() {
  const zalo = new Zalo({
    selfListen: false,
    checkUpdate: false,
  });

  const cookieRaw = process.env.ZALO_COOKIE || "";
  const imei = process.env.ZALO_IMEI || "";
  const userAgent = process.env.ZALO_USER_AGENT || "";

  if (!cookieRaw || !imei || !userAgent) {
    throw new Error("Thieu ZALO_COOKIE, ZALO_IMEI hoac ZALO_USER_AGENT");
  }

  const cookie = JSON.parse(cookieRaw);
  const api = await zalo.login({ cookie, imei, userAgent });
  console.log("Dang nhap Zalo thanh cong.");

  api.listener.on("message", async (msg) => {
    try {
      const threadId = extractThreadId(msg);
      const threadType = msg?.type;
      const content = extractContent(msg);

      console.log("RAW_MSG:", {
        threadId,
        type: threadType,
        allowed: isAllowedThread(threadId),
        content,
      });

      if (!threadId || !content) return;

      if (!isAllowedThread(threadId)) {
        console.log("DROP_BY_ALLOWED_THREADS:", threadId, "ALLOWED:", ALLOWED_THREADS);
        return;
      }

      const lower = content.toLowerCase();

      if (lower === "!help" || lower === "/help") {
        await sendMessageSafe(
          api,
          threadId,
          [
            "Danh sách lệnh:",
            "- !help / /help: xem lệnh",
            "- /ping: kiểm tra độ trễ & uptime",
            "- /id: xem threadId & type hiện tại",
            "- /info: thông tin runtime bot",
            "- /say <text>: bot lặp lại nội dung",
            "- /nhac <tên bài>: tìm nhạc SoundCloud (chọn 1-5)",
          ].join("\n"),
          threadType
        );
        return;
      }

      if (lower === "/ping") {
        const t0 = Date.now();
        await sendMessageSafe(api, threadId, `Pong! (${Date.now() - t0}ms) | Up: ${formatUptime(Date.now() - STARTED_AT)}`, threadType);
        return;
      }

      if (lower === "/id") {
        await sendMessageSafe(
          api,
          threadId,
          `threadId: ${threadId}\ntype: ${threadType}\nuidFrom: ${msg?.data?.uidFrom || "?"}`,
          threadType
        );
        return;
      }

      if (lower === "/info") {
        const rssMb = (process.memoryUsage().rss / 1024 / 1024).toFixed(1);
        await sendMessageSafe(
          api,
          threadId,
          `Node: ${process.version} | RAM: ${rssMb}MB | Load: ${os.loadavg()[0].toFixed(2)} | ForceVoice: ${FORCE_VOICE}`,
          threadType
        );
        return;
      }

      if (lower.startsWith("/say ")) {
        const text = content.slice(5).trim();
        if (text) await sendMessageSafe(api, threadId, text, threadType);
        return;
      }

      if (/^[1-5]$/.test(content) && pendingSelections.has(threadId)) {
        const list = pendingSelections.get(threadId);
        const track = list[Number(content) - 1];
        if (!track) return;
        await sendMessageSafe(api, threadId, `Đang xử lý: ${track.title}...`, threadType);
        await deliverTrack(api, threadId, track, threadType);
        return;
      }

      if (lower.startsWith("/nhac ")) {
        const query = content.slice(6).trim();
        if (!query) return;
        const tracks = await searchSoundCloud(query);
        if (tracks.length === 0) {
          await sendMessageSafe(api, threadId, "Không tìm thấy bài phù hợp.", threadType);
          return;
        }
        pendingSelections.set(threadId, tracks);
        const lines = tracks.map((t, i) => `${i + 1}. ${t.title} (${t.user?.username || "?"})`);
        await sendMessageSafe(api, threadId, `Chọn 1-5:\n${lines.join("\n")}`, threadType);
      }
    } catch (err) {
      console.error("Listener error:", err?.message || err);
    }
  });

  api.listener.start();
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
