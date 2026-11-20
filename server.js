// TikLiveX bridge — TikTok Live → WebSocket & Polling Roblox + RGBA Avatar Renderer
const express = require("express");
const http = require("http");
const { WebSocketServer } = require("ws");
const TikTokLive = require("tiktok-live-connector");
const sharp = require("sharp");

// Robust import handling untuk CJS
const TikTokLiveConnection =
  TikTokLive.TikTokLiveConnection ||
  TikTokLive.default?.TikTokLiveConnection ||
  TikTokLive;
const WebcastEvent =
  TikTokLive.WebcastEvent || TikTokLive.default?.WebcastEvent;
const ControlEvent =
  TikTokLive.ControlEvent || TikTokLive.default?.ControlEvent;

const PORT = Number(process.env.PORT || 8787);
const ROBLOX_WEBHOOK = process.env.ROBLOX_WEBHOOK || "";

const app = express();
app.use(express.json());
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

/** username -> { chats: [], gifts: [], likes: [] } */
const robloxQueues = new Map();
/** username -> { client, interval, paused, isDestroyed, viewers, totalLikes, profilePictureUrl } */
const activeConnections = new Map();
/** 🎯 tiktokName -> robloxUsername/Chat */
const userRobloxCache = new Map();

// 🖼️ Cache URL Avatar & RGBA Bytes untuk Penonton & Streamer
const viewerAvatars = new Map();
const avatarRgbaCache = new Map();
const AVATAR_SIZE = 64;

// 🪙 KAMUS HARGA CADANGAN (Mencegah koin 0💎 tanpa enableExtendedGiftInfo)
const GIFT_PRICES = {
  rose: 1,
  mawar: 1,
  "heart me": 1,
  "finger heart": 1,
  mic: 1,
  "ice cream": 1,
  panda: 5,
  "fire fires": 5,
  doughnut: 30,
  donat: 30,
  donut: 30,
  perfume: 20,
  parfum: 20,
  "travel with you": 299,
  coronet: 99,
  "paper crane": 99,
  miska: 100,
  leon: 34999,
  universe: 44999,
  "tiktok shuttle": 20000,
  interstellar: 10000,
};

const clean = (u) => String(u || "").replace("@", "").trim().toLowerCase();
const getQueue = (u) => {
  if (!robloxQueues.has(u)) robloxQueues.set(u, { chats: [], gifts: [], likes: [] });
  return robloxQueues.get(u);
};

// ---- HTTP Endpoint untuk Roblox & Web --------------------------------------
app.get("/", (_req, res) => res.send("TikLiveX bridge is running 🚀"));

app.get("/get-events", (req, res) => {
  const u = clean(req.query.username);
  if (!u) return res.status(400).json({ error: "Parameter 'username' dibutuhkan" });
  const q = robloxQueues.get(u) || { chats: [], gifts: [], likes: [] };
  robloxQueues.set(u, { chats: [], gifts: [], likes: [] });
  res.json(q);
});

app.get("/disconnect", (req, res) => {
  const u = clean(req.query.username);
  if (!u) return res.status(400).send("Kirimkan ?username=nama_tiktok");
  cleanUpConnection(u);
  res.send(`✅ Koneksi TikTok @${u} dimatikan.`);
});

// 🎨 ENDPOINT UTAMA RGBA AVATAR UNTUK ROBLOX (EditableImage)
app.get("/api/avatar/:username/rgba", async (req, res) => {
  const username = clean(req.params.username);

  if (!username || !/^[\w.]{1,40}$/.test(username)) {
    return res.status(400).json({ error: "Invalid username" });
  }

  // Cek cache RGBA (berlaku 5 menit)
  const cached = avatarRgbaCache.get(username);
  if (cached && Date.now() - cached.timestamp < 300000) {
    res.setHeader("X-Image-Width", String(AVATAR_SIZE));
    res.setHeader("X-Image-Height", String(AVATAR_SIZE));
    res.setHeader("Cache-Control", "private, max-age=300");
    res.setHeader("Content-Type", "application/octet-stream");
    return res.send(cached.rawRgba);
  }

  // Cari URL avatar dari viewerAvatars atau activeConnections
  let avatarUrl = viewerAvatars.get(username);
  if (!avatarUrl) {
    const state = activeConnections.get(username);
    avatarUrl = state?.profilePictureUrl || "";
  }

  if (!avatarUrl) {
    console.log(`[Avatar RGBA] URL tidak ditemukan untuk user: ${username}`);
    return res.status(404).json({ error: "Avatar URL tidak ditemukan" });
  }

  try {
    // 1. Download bytes gambar dari CDN TikTok
    const response = await fetch(avatarUrl, {
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; RoLive/1.0)",
        "Referer": "https://www.tiktok.com/",
      },
    });

    if (!response.ok) {
      return res.status(502).json({ error: "Gagal mendownload gambar dari CDN TikTok" });
    }

    const arrayBuffer = await response.arrayBuffer();
    const imageBuffer = Buffer.from(arrayBuffer);

    // 2. Proses menggunakan Sharp (Resize ke 64x64, format RGBA mentah)
    const rawRgba = await sharp(imageBuffer)
      .resize(AVATAR_SIZE, AVATAR_SIZE, {
        fit: "contain",
        background: { r: 0, g: 0, b: 0, alpha: 0 },
      })
      .ensureAlpha()
      .raw()
      .toBuffer();

    // 3. Simpan ke cache
    avatarRgbaCache.set(username, { timestamp: Date.now(), rawRgba });

    // 4. Kirim sebagai binary stream murni ke Roblox
    res.setHeader("X-Image-Width", String(AVATAR_SIZE));
    res.setHeader("X-Image-Height", String(AVATAR_SIZE));
    res.setHeader("Cache-Control", "private, max-age=300");
    res.setHeader("Content-Type", "application/octet-stream");
    return res.send(rawRgba);

  } catch (err) {
    console.error(`[Avatar RGBA Error] @${username}:`, err.message);
    return res.status(422).json({ error: "Gagal memproses gambar avatar" });
  }
});

// ---- Helpers ---------------------------------------------------------------
function broadcast(username, obj) {
  const msg = JSON.stringify({ ...obj, username });
  for (const ws of wss.clients) {
    if (ws.readyState === 1 && (ws.mirror || ws.watching?.has(username))) ws.send(msg);
  }
}

function cleanUpConnection(username) {
  const c = activeConnections.get(username);
  if (c) {
    c.isDestroyed = true;
    if (c.interval) clearInterval(c.interval);
    try {
      c.client.disconnect();
    } catch {}
    activeConnections.delete(username);
    console.log(`🔴 koneksi @${username} dimatikan`);
  }
  robloxQueues.delete(username);
  broadcast(username, { type: "disconnected", reason: "manual" });
}

// Helper untuk ekstrak URL Avatar dari Webcast Protobuf TikTok
function extractAvatarUrl(user) {
  if (!user) return "";
  if (typeof user.profilePictureUrl === "string" && user.profilePictureUrl.length > 0) {
    return user.profilePictureUrl;
  }
  const picObj = user.profilePicture || user.avatarThumb || user.avatarMedium || user.avatarLarge;
  if (picObj) {
    if (Array.isArray(picObj.urlList) && picObj.urlList.length > 0) return picObj.urlList[0];
    if (Array.isArray(picObj.urls) && picObj.urls.length > 0) return picObj.urls[0];
  }
  return "";
}

// ---- Koneksi TikTok (Dengan SessionID & Jeda Anti Rate-Limit) --------------
async function connectToTikTok(username) {
  getQueue(username);

  const existing = activeConnections.get(username);
  if (existing) {
    broadcast(username, { type: "connected" });
    return;
  }

  // Beri jeda acak 500ms - 1500ms untuk mencegah spam request masif saat banyak user masuk
  await new Promise((resolve) => setTimeout(resolve, Math.random() * 1000 + 500));

  console.log(`🔍 connecting @${username}…`);
  
  // 🛡️ Menggunakan sessionId dari Environment Variable Railway untuk bypass rate-limit
  const client = new TikTokLiveConnection(username, {
    sessionId: process.env.TIKTOK_SESSION_ID, 
    enableExtendedGiftInfo: false,
    requestOptions: {
      timeout: 15000
    }
  });

  const state = { 
    client, 
    interval: null, 
    paused: false, 
    isDestroyed: false, 
    viewers: 0, 
    totalLikes: 0,
    profilePictureUrl: ""
  };
  activeConnections.set(username, state);

  // --- CHAT ---
  const handleChat = (d) => {
    if (state.isDestroyed || state.paused) return;

    const user = d.user || {};
    const uniqueId = user.uniqueId || user.displayId || d.uniqueId || "unknown";
    const nickname = user.nickname || d.nickname || uniqueId;
    const avatarUrl = extractAvatarUrl(user);
    const comment = d.comment || d.content || "";

    if (avatarUrl && uniqueId) {
      viewerAvatars.set(uniqueId.toLowerCase(), avatarUrl);
    }

    if (comment.length > 0) {
      userRobloxCache.set(clean(uniqueId), comment);
      
      console.log(`💬 @${username} ${nickname}: ${comment}`);
      broadcast(username, {
        type: "chat",
        user: { uniqueId, nickname, avatarUrl },
        comment,
        ts: Date.now(),
      });

      getQueue(username).chats.push({
        robloxName: comment,
        tiktokName: uniqueId,
        nickname: nickname,
        avatarUrl: avatarUrl,
      });
    }
  };

  // --- GIFT ---
  const handleGift = (d) => {
    if (state.isDestroyed || state.paused) return;

    const user = d.user || {};
    const uniqueId = user.uniqueId || user.displayId || d.uniqueId || "unknown";
    const nickname = user.nickname || d.nickname || uniqueId;
    const avatarUrl = extractAvatarUrl(user);

    if (avatarUrl && uniqueId) {
      viewerAvatars.set(uniqueId.toLowerCase(), avatarUrl);
    }

    const giftName =
      d.giftDetails?.giftName || d.gift?.name || d.gift?.describe || `Gift ${d.giftId ?? ""}`.trim();
    const giftCount = Number(d.repeatCount || d.count || d.comboCount || 1);

    let singleGiftCost = Number(
      d.giftDetails?.diamondCount ?? d.gift?.diamondCount ?? d.diamondCount ?? 0
    );

    if (!singleGiftCost || singleGiftCost === 0) {
      const searchName = giftName.toLowerCase().trim();
      singleGiftCost = GIFT_PRICES[searchName] || 1;
    }

    const isComboFinished = d.repeatEnd === true || d.repeatEnd === 1;
    const isNoComboType = !d.gift || d.gift.combo === false;
    const isBigGift = singleGiftCost >= 100;

    if (isComboFinished || isNoComboType || isBigGift) {
      const totalDiamonds = singleGiftCost * giftCount;
      const savedRobloxName = userRobloxCache.get(clean(uniqueId)) || uniqueId;

      console.log(`🎁 @${username} ${uniqueId}: ${giftName} x${giftCount} (${totalDiamonds}💎) | Spawn Target: ${savedRobloxName}`);

      broadcast(username, {
        type: "gift",
        user: { uniqueId, nickname, avatarUrl },
        giftName,
        diamondCount: singleGiftCost,
        repeatCount: giftCount,
        ts: Date.now(),
      });

      getQueue(username).gifts.push({
        tiktokName: uniqueId,
        robloxName: savedRobloxName,
        nickname: nickname,
        avatarUrl: avatarUrl,
        giftName,
        count: giftCount,
        totalDiamonds: totalDiamonds,
        coinCount: totalDiamonds,
      });
    }
  };

  // --- LIKE ---
  const handleLike = (d) => {
    if (state.isDestroyed || state.paused) return;
    const user = d.user || {};
    const uniqueId = user.uniqueId || user.displayId || d.uniqueId || "unknown";
    const nickname = user.nickname || d.nickname || uniqueId;
    
    const likeCount = Number(d?.likeCount ?? d?.count ?? d?.like_count ?? 1);
    const rawTotal = Number(d?.totalLikeCount ?? d?.totalLikes ?? d?.total_like_count ?? 0);
    
    if (rawTotal > state.totalLikes) {
      state.totalLikes = rawTotal;
    } else {
      state.totalLikes += likeCount;
    }

    broadcast(username, {
      type: "like",
      user: { uniqueId, nickname },
      likeCount,
      totalLikeCount: state.totalLikes,
      ts: Date.now(),
    });
    
    getQueue(username).likes.push({ 
      tiktokName: uniqueId, 
      likeCount, 
      totalLikeCount: state.totalLikes, 
      ts: Date.now() 
    });
  };

  // --- VIEWER ---
  const handleViewer = (d) => {
    if (state.isDestroyed || state.paused) return;
    const count = Number(d?.viewerCount ?? d?.count ?? d?.userCount ?? d?.displayCount ?? d?.total ?? 0);
    if (count > 0) {
      state.viewers = count;
      broadcast(username, { type: "viewer", viewerCount: count });
    }
  };

  client.on(WebcastEvent.CHAT, handleChat);
  client.on(WebcastEvent.GIFT, handleGift);
  client.on(WebcastEvent.LIKE, handleLike);
  client.on(WebcastEvent.ROOM_USER, handleViewer);
  client.on(WebcastEvent.STREAM_END, () =>
    broadcast(username, { type: "disconnected", reason: "streamEnd" })
  );
  client.on(ControlEvent.DISCONNECTED, () =>
    broadcast(username, { type: "disconnected", reason: "connectionClosed" })
  );
  client.on(ControlEvent.ERROR, (e) =>
    console.error(`⚠️ @${username} error:`, e?.message || e)
  );

  client
    .connect()
    .then((s) => {
      if (state.isDestroyed) {
        void client.disconnect();
        return;
      }
      console.log(`✅ terhubung @${username}`);

      const owner = s?.roomInfo?.owner || s?.roomInfo || {};
      const streamerAvatar = extractAvatarUrl(owner);
      if (streamerAvatar) {
        state.profilePictureUrl = streamerAvatar;
      }

      const initialViewers = Number(s?.roomInfo?.user_count ?? s?.viewerCount ?? 0);
      if (initialViewers > 0) {
        state.viewers = initialViewers;
      }

      broadcast(username, { type: "connected", roomId: s?.roomId });
      if (state.viewers) broadcast(username, { type: "viewer", viewerCount: state.viewers });
    })
    .catch((err) => {
      console.error(`❌ gagal connect @${username}:`, err?.message || err);
      broadcast(username, { type: "error", message: String(err?.message || err) });
      activeConnections.delete(username);
    });
}

// ---- WebSocket Server ------------------------------------------------------
wss.on("connection", (ws) => {
  ws.watching = new Set();
  ws.mirror = false;
  console.log("✅ UI terhubung via WebSocket");

  ws.on("message", async (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      const u = clean(raw.toString());
      if (u) {
        ws.watching.add(u);
        connectToTikTok(u);
      }
      return;
    }

    const op = msg.op || msg.action || msg.type || msg.event;
    const username = clean(msg.username || msg.data?.username || msg.target || msg.room);

    if (op === "mirror") {
      ws.mirror = msg.enabled !== false;
      return;
    }

    if (op === "roblox_push") {
      if (ROBLOX_WEBHOOK) {
        try {
          await fetch(ROBLOX_WEBHOOK, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              ruleName: msg.ruleName,
              payload: msg.payload,
              ctx: msg.ctx,
              ts: Date.now(),
            }),
          });
        } catch (e) {
          console.error("ROBLOX_WEBHOOK error:", e?.message || e);
        }
      }
      return;
    }

    if (!username) return;

    if (op === "disconnect" || op === "unsubscribe" || op === "remove") {
      ws.watching.delete(username);
      if (!isWatchedByAnyone(username)) cleanUpConnection(username);
    } else if (op === "pause") {
      const s = activeConnections.get(username);
      if (s) s.paused = true;
    } else if (op === "resume") {
      const s = activeConnections.get(username);
      if (s) s.paused = false;
    } else {
      ws.watching.add(username);
      connectToTikTok(username);
    }
  });

  ws.on("close", () => {
    for (const u of ws.watching) {
      if (!isWatchedByAnyone(u, ws)) cleanUpConnection(u);
    }
    ws.watching.clear();
  });
});

function isWatchedByAnyone(username, except) {
  for (const c of wss.clients) {
    if (c !== except && c.readyState === 1 && c.watching?.has(username)) return true;
  }
  return false;
}

server.listen(PORT, () => console.log(`🚀 TikLiveX bridge listening on port ${PORT}`));
