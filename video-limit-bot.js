'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { MongoClient } = require('mongodb');

/**
 * Telegram Video Limit & Tanlov Boti (Node.js v24.21.0 + MongoDB + Web Admin Panel)
 *
 * Imkoniyatlari:
 * - MongoDB bilan to'liq integratsiya (Render.com qayta ishga tushganda ham ma'lumotlar saqlanadi)
 * - Har bir ishtirokchi uchun 1 ta video limiti va majburiy obuna tekshiruvi
 * - Admin uchun doimiy ko'rinib turadigan "⚙️ Admin panel" tugmasi
 * - Admin bot ichidan ham, veb paneldan ham video MB hajmi va soniya limitini o'zgartira oladi
 * - Inline ovoz berish (❤️) va Top reyting (/top)
 * - Parol bilan himoyalangan Veb Admin Panel (/admin) + CSV eksport
 */

// -------------------- .ENV YUKLOVCHI --------------------
function loadEnvFile(envPath) {
  try {
    if (!fs.existsSync(envPath)) return;
    const content = fs.readFileSync(envPath, 'utf8');
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eqIdx = line.indexOf('=');
      if (eqIdx === -1) continue;
      const key = line.slice(0, eqIdx).trim();
      let val = line.slice(eqIdx + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) ||
          (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (key && !Object.hasOwn(process.env, key)) {
        process.env[key] = val;
      }
    }
  } catch (err) {
    console.error('.env faylini o\'qishda xatolik:', err.message);
  }
}

loadEnvFile(path.join(__dirname, '.env'));

function parseAdminIds(raw) {
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => Number.parseInt(s.trim(), 10))
    .filter((n) => Number.isInteger(n) && n > 0);
}

// ==================== SOZLAMALAR ====================
const CONFIG = {
  BOT_TOKEN: process.env.BOT_TOKEN || '',
  MONGODB_URI: process.env.MONGODB_URI || '',
  MONGODB_DB_NAME: process.env.MONGODB_DB_NAME || 'video_limit_bot',

  CHANNELS: [
    {
      id: process.env.CHANNEL_ID || '@KANAL_USERNAME',
      url: process.env.CHANNEL_URL || 'https://t.me/KANAL_USERNAME',
      title: process.env.CHANNEL_TITLE || 'Asosiy kanal'
    }
  ],

  GROUP_ID: process.env.GROUP_ID || '',
  ADMIN_IDS: parseAdminIds(process.env.ADMIN_IDS),
  ADMIN_PASSWORD: process.env.ADMIN_PASSWORD || 'admin12345',
  PUBLIC_URL: process.env.RENDER_EXTERNAL_URL || process.env.PUBLIC_URL || '',

  DEFAULT_MAX_DURATION_SEC: Number.parseInt(process.env.MAX_VIDEO_DURATION_SEC || '120', 10),
  DEFAULT_MAX_SIZE_MB: Number.parseInt(process.env.MAX_VIDEO_SIZE_MB || '50', 10),
  REQUIRE_ADMIN_APPROVAL: process.env.REQUIRE_ADMIN_APPROVAL === 'true',
  ENABLE_VOTING: process.env.ENABLE_VOTING !== 'false',
  DELETE_DIRECT_GROUP_VIDEOS: process.env.DELETE_DIRECT_GROUP_VIDEOS !== 'false',

  RATE_LIMIT_MS: 1200,
  PORT: Number.parseInt(process.env.PORT || '3000', 10)
};

const SESSION_SECRET = crypto
  .createHash('sha256')
  .update((CONFIG.BOT_TOKEN || 'fallback') + ':' + CONFIG.ADMIN_PASSWORD)
  .digest();

let botUsername = '';
let mongoClient = null;
let collections = null;

const processingUsers = new Set();
const processingVotes = new Set();
const userLastAction = new Map();
const adminInputState = new Map(); // userId -> 'await_mb' | 'await_sec'

// -------------------- MONGODB ULANISHI --------------------
async function initMongo() {
  if (!CONFIG.MONGODB_URI) {
    throw new Error('MONGODB_URI kiritilmagan! .env yoki Render Environment Variables ni tekshiring.');
  }
  mongoClient = new MongoClient(CONFIG.MONGODB_URI);
  await mongoClient.connect();
  const db = mongoClient.db(CONFIG.MONGODB_DB_NAME);

  collections = {
    settings: db.collection('settings'),
    participants: db.collection('participants'),
    pending: db.collection('pending'),
    votes: db.collection('votes')
  };

  await collections.participants.createIndex({ userId: 1 }, { unique: true });
  await collections.participants.createIndex({ number: 1 }, { unique: true });
  await collections.pending.createIndex({ userId: 1 }, { unique: true });
  // Eski voterId_1 unique indeksini olib tashlash (har bir videoga 1 marta 1-10 baho berish uchun)
  await collections.votes.dropIndex('voterId_1').catch(() => {});
  await collections.votes.createIndex({ voterId: 1, participantNumber: 1 }, { unique: true });
  await collections.votes.createIndex({ participantNumber: 1 });

  const initialChannels = (CONFIG.CHANNELS || []).filter(
    (c) => c.id && c.id !== '@KANAL_USERNAME'
  );

  await collections.settings.updateOne(
    { _id: 'global' },
    {
      $setOnInsert: {
        isOpen: true,
        counter: 0,
        maxDurationSec: CONFIG.DEFAULT_MAX_DURATION_SEC,
        maxSizeMb: CONFIG.DEFAULT_MAX_SIZE_MB,
        channels: initialChannels,
        groupId: CONFIG.GROUP_ID || ''
      }
    },
    { upsert: true }
  );

  // Counter va qatnashchilar tartib raqamini sinxronlash (E11000 xatosini oldini olish)
  const topParticipant = await collections.participants
    .find({}, { projection: { number: 1 } })
    .sort({ number: -1 })
    .limit(1)
    .toArray();
  const maxNum = topParticipant[0]?.number ?? 0;
  if (maxNum > 0) {
    await collections.settings.updateOne(
      { _id: 'global', counter: { $lt: maxNum } },
      { $set: { counter: maxNum } }
    );
  }

  console.log('✅ MongoDB ga muvaffaqiyatli ulandi');
}

async function getSettings() {
  const doc = await collections.settings.findOne({ _id: 'global' });
  const dbGroupId = typeof doc?.groupId === 'string' ? doc.groupId.trim() : '';
  return {
    isOpen: doc?.isOpen ?? true,
    counter: doc?.counter ?? 0,
    maxDurationSec: doc?.maxDurationSec ?? CONFIG.DEFAULT_MAX_DURATION_SEC,
    maxSizeMb: doc?.maxSizeMb ?? CONFIG.DEFAULT_MAX_SIZE_MB,
    channels: Array.isArray(doc?.channels) ? doc.channels : [],
    groupId: dbGroupId || (CONFIG.GROUP_ID || '').trim()
  };
}

// -------------------- TELEGRAM API (NODE 24 NATIVE FETCH) --------------------
async function tgApi(method, payload, timeoutMs = 15000) {
  const res = await fetch(`https://api.telegram.org/bot${CONFIG.BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload ?? {}),
    signal: AbortSignal.timeout(timeoutMs)
  });
  const rawText = await res.text();
  let json;
  try {
    json = JSON.parse(rawText);
  } catch {
    throw new Error(`Telegram API javobi noto'g'ri (HTTP ${res.status})`);
  }
  if (!json.ok) {
    const err = new Error(json.description || 'Telegram API xatoligi');
    err.errorCode = json.error_code;
    err.parameters = json.parameters;
    throw err;
  }
  return json.result;
}

// -------------------- YORDAMCHI FUNKSIYALAR --------------------
function isAdmin(userId) {
  return Number.isInteger(userId) && CONFIG.ADMIN_IDS.includes(userId);
}

function isRateLimited(userId) {
  const now = Date.now();
  const last = userLastAction.get(userId) ?? 0;
  if (now - last < CONFIG.RATE_LIMIT_MS) return true;
  userLastAction.set(userId, now);
  if (userLastAction.size > 5000) {
    for (const [k, ts] of userLastAction.entries()) {
      if (now - ts > 60000) userLastAction.delete(k);
    }
  }
  return false;
}

function formatUserName(user) {
  if (!user) return 'Ishtirokchi';
  const combined = `${user.first_name ?? ''} ${user.last_name ?? ''}`.trim();
  return (combined || 'Ishtirokchi').slice(0, 64);
}

function escapeHtml(text) {
  return String(text ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

async function getMissingChannels(userId) {
  const settings = await getSettings();
  const channels = settings.channels || [];
  if (channels.length === 0) return [];

  const missing = [];
  const allowed = new Set(['creator', 'administrator', 'member', 'restricted']);
  for (const ch of channels) {
    try {
      const member = await tgApi('getChatMember', { chat_id: ch.id, user_id: userId });
      if (!allowed.has(member.status)) missing.push(ch);
    } catch (err) {
      console.error(`Obuna tekshirishda xatolik (${ch.id}):`, err.message);
      missing.push(ch);
    }
  }
  return missing;
}

function getMainReplyKeyboard(userId) {
  const keyboard = [
    [{ text: '🎬 Video yuborish' }, { text: '📊 Mening natijam' }],
    [{ text: '🏆 Reyting (Top-5)' }, { text: 'ℹ️ Qoidalar' }]
  ];
  if (isAdmin(userId)) {
    keyboard.push([{ text: '⚙️ Admin panel' }]);
  }
  return {
    keyboard,
    resize_keyboard: true,
    is_persistent: true
  };
}

function getSubscribeKeyboard(missingChannels) {
  const list = missingChannels?.length ? missingChannels : CONFIG.CHANNELS;
  const rows = list.map((ch) => [{ text: `📢 ${ch.title || 'Kanalga obuna bo\'lish'}`, url: ch.url }]);
  rows.push([{ text: '✅ Obunani tekshirish', callback_data: 'check_sub' }]);
  return { inline_keyboard: rows };
}

function getVoteKeyboard(participantNumber, stats = { count: 0, totalScore: 0, avgScore: 0 }) {
  if (!CONFIG.ENABLE_VOTING) return undefined;
  const count = stats?.count ?? 0;
  const totalScore = stats?.totalScore ?? 0;
  const avgText = count > 0 ? Number(stats.avgScore).toFixed(1) : '0.0';
  const row1 = [1, 2, 3, 4, 5].map((n) => ({
    text: String(n),
    callback_data: `rate:${participantNumber}:${n}`
  }));
  const row2 = [6, 7, 8, 9, 10].map((n) => ({
    text: String(n),
    callback_data: `rate:${participantNumber}:${n}`
  }));
  return {
    inline_keyboard: [
      [{ text: `⭐ ${avgText}/10 • ${totalScore} ball (${count} ta baho)`, callback_data: `rate_info:${participantNumber}` }],
      row1,
      row2
    ]
  };
}

async function getParticipantVoteStats(participantNumber) {
  const agg = await collections.votes.aggregate([
    { $match: { participantNumber } },
    {
      $group: {
        _id: '$participantNumber',
        count: { $sum: 1 },
        totalScore: { $sum: { $ifNull: ['$score', 1] } }
      }
    }
  ]).toArray();
  const row = agg[0];
  if (!row || row.count === 0) {
    return { count: 0, totalScore: 0, avgScore: 0 };
  }
  return {
    count: row.count,
    totalScore: row.totalScore,
    avgScore: Number((row.totalScore / row.count).toFixed(2))
  };
}

function getResubmitKeyboard() {
  return {
    inline_keyboard: [
      [{ text: '🗑 Videoni o\'chirib qayta yuklash', callback_data: 'resubmit:ask' }]
    ]
  };
}

async function deleteUserSubmission(userId) {
  const settings = await getSettings();
  const deletedParticipant = await collections.participants.findOneAndDelete({ userId });
  const deletedPending = await collections.pending.findOneAndDelete({ userId });

  if (deletedParticipant) {
    if (settings.groupId && deletedParticipant.groupMessageId) {
      await tgApi('deleteMessage', {
        chat_id: settings.groupId,
        message_id: deletedParticipant.groupMessageId
      }).catch(() => {});
    }
    await collections.votes.deleteMany({ participantNumber: deletedParticipant.number });
  }

  return { deletedParticipant, deletedPending };
}

function isSafeChannelUrl(url) {
  return typeof url === 'string' && /^(https:\/\/t\.me\/|http:\/\/t\.me\/|tg:\/\/)/i.test(url.trim());
}

function parseChannelInput(raw) {
  const parts = String(raw ?? '').split('|').map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) return null;

  let id = parts[0];
  let title = parts[1] || '';
  let url = parts[2] || '';

  if (id.startsWith('https://t.me/') || id.startsWith('http://t.me/')) {
    const slug = id.replace(/^https?:\/\/t\.me\//i, '').split('/')[0];
    if (slug && !slug.startsWith('+')) {
      url = url || id;
      id = '@' + slug;
    }
  }

  if (!/^(@[A-Za-z0-9_]{4,}|-100\d{5,20})$/.test(id)) {
    return null;
  }

  if (!url && id.startsWith('@')) {
    url = `https://t.me/${id.slice(1)}`;
  }
  if (!isSafeChannelUrl(url)) {
    return null;
  }
  if (!title) {
    title = id;
  }
  return { id, title: title.slice(0, 64), url: url.trim() };
}

function parseGroupInput(raw) {
  const val = String(raw ?? '').trim();
  if (/^(-100\d{5,20}|-\d{5,20}|@[A-Za-z0-9_]{4,})$/.test(val)) {
    return val;
  }
  return null;
}

function buildAdminInlineKeyboard(settings) {
  const toggleBtn = settings.isOpen
    ? { text: '🔴 Qabulni yopish', callback_data: 'adm:close' }
    : { text: '🟢 Qabulni ochish', callback_data: 'adm:open' };

  const rows = [
    [
      { text: '📊 Statistika', callback_data: 'adm:stats' },
      { text: '🏆 Top-10', callback_data: 'adm:top' }
    ],
    [
      { text: `📏 MB limiti (${settings.maxSizeMb} MB)`, callback_data: 'adm:set_mb' },
      { text: `⏱ Soniya limiti (${settings.maxDurationSec} s)`, callback_data: 'adm:set_sec' }
    ],
    [
      { text: `📢 Kanallar (${(settings.channels || []).length} ta)`, callback_data: 'adm:channels' },
      { text: '💬 Guruhni sozlash', callback_data: 'adm:set_group' }
    ],
    [
      { text: '⏳ Kutayotganlar', callback_data: 'adm:pending' }
    ],
    [
      toggleBtn
    ]
  ];

  if (CONFIG.PUBLIC_URL) {
    const cleanUrl = CONFIG.PUBLIC_URL.replace(/\/+$/, '');
    rows.push([{ text: '🌐 Veb Admin Panelni ochish', url: `${cleanUrl}/admin` }]);
  }
  return { inline_keyboard: rows };
}

async function sendAdminPanel(chatId) {
  const settings = await getSettings();
  const total = await collections.participants.countDocuments();
  const pendingCount = await collections.pending.countDocuments();

  const text =
    `⚙️ <b>Admin boshqaruv paneli</b>\n\n` +
    `📌 Qabul holati: <b>${settings.isOpen ? '🟢 Ochiq' : '🔴 Yopiq'}</b>\n` +
    `👥 Qatnashchilar: <b>${total} ta</b>\n` +
    `⏳ Tasdiq kutayotganlar: <b>${pendingCount} ta</b>\n` +
    `📏 Maksimal hajm: <b>${settings.maxSizeMb} MB</b>\n` +
    `⏱ Maksimal davomiylik: <b>${settings.maxDurationSec} soniya</b>\n` +
    `📢 Majburiy kanallar: <b>${(settings.channels || []).length} ta</b>\n` +
    `💬 Video guruhi: <code>${escapeHtml(settings.groupId || 'Kiritilmagan!')}</code>`;

  await tgApi('sendMessage', {
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    reply_markup: buildAdminInlineKeyboard(settings)
  });
}

async function publishVideoToGroup(entry) {
  const settings = await getSettings();
  let groupId = settings.groupId;
  if (!groupId || groupId === '-1001234567890') {
    throw new Error('Guruh ID (GROUP_ID) sozlanmagan! Admin paneldan guruhni kiriting.');
  }

  const updated = await collections.settings.findOneAndUpdate(
    { _id: 'global' },
    { $inc: { counter: 1 } },
    { returnDocument: 'after' }
  );
  const nextNumber = updated?.counter ?? 1;

  const unamePart = entry.username ? ` (@${escapeHtml(entry.username)})` : '';
  let caption = `🎬 <b>Ishtirokchi №${nextNumber}</b>\n👤 ${escapeHtml(entry.name)}${unamePart}`;
  if (entry.caption?.trim()) {
    caption += `\n\n💬 ${escapeHtml(entry.caption.trim().slice(0, 500))}`;
  }

  const method = entry.isDocument ? 'sendDocument' : 'sendVideo';
  const payload = {
    chat_id: groupId,
    [entry.isDocument ? 'document' : 'video']: entry.fileId,
    caption,
    parse_mode: 'HTML'
  };
  const kb = getVoteKeyboard(nextNumber, { count: 0, totalScore: 0, avgScore: 0 });
  if (kb) payload.reply_markup = kb;

  let sentMsg;
  try {
    sentMsg = await tgApi(method, payload);
  } catch (err) {
    // Guruh superguruhga ko'chirilgan bo'lsa avtomatik yangilash va qayta urinish
    const migratedId = err.parameters?.migrate_to_chat_id;
    if (migratedId) {
      groupId = String(migratedId);
      payload.chat_id = groupId;
      await collections.settings.updateOne({ _id: 'global' }, { $set: { groupId } });
      try {
        sentMsg = await tgApi(method, payload);
      } catch (retryErr) {
        await collections.settings.updateOne(
          { _id: 'global', counter: nextNumber },
          { $inc: { counter: -1 } }
        ).catch(() => {});
        throw retryErr;
      }
    } else {
      await collections.settings.updateOne(
        { _id: 'global', counter: nextNumber },
        { $inc: { counter: -1 } }
      ).catch(() => {});
      throw err;
    }
  }

  await collections.participants.insertOne({
    number: nextNumber,
    userId: entry.userId,
    name: entry.name,
    username: entry.username || null,
    fileId: entry.fileId,
    isDocument: Boolean(entry.isDocument),
    groupMessageId: sentMsg.message_id,
    submittedAt: new Date()
  });

  return nextNumber;
}

async function getTopParticipants(limit = 5) {
  const participants = await collections.participants.find({}).toArray();
  if (participants.length === 0) return [];

  const voteAgg = await collections.votes.aggregate([
    {
      $group: {
        _id: '$participantNumber',
        count: { $sum: 1 },
        totalScore: { $sum: { $ifNull: ['$score', 1] } }
      }
    }
  ]).toArray();
  const voteMap = new Map(voteAgg.map((v) => [v._id, v]));

  return participants
    .map((p) => {
      const stat = voteMap.get(p.number);
      const votes = stat?.count ?? 0;
      const totalScore = stat?.totalScore ?? 0;
      const avgScore = votes > 0 ? Number((totalScore / votes).toFixed(2)) : 0;
      return {
        number: p.number,
        name: p.name,
        username: p.username,
        userId: p.userId,
        votes,
        totalScore,
        avgScore
      };
    })
    .sort((a, b) => b.totalScore - a.totalScore || b.avgScore - a.avgScore || b.votes - a.votes || a.number - b.number)
    .slice(0, limit);
}

// -------------------- LICHKA XABARLARINI QAYTA ISHLASH --------------------
async function handlePrivateMessage(msg) {
  const user = msg.from;
  if (!user || user.is_bot) return;

  const userId = user.id;
  const chatId = msg.chat.id;
  const text = (msg.text ?? '').trim();

  const videoMedia = msg.video || (msg.document?.mime_type?.startsWith('video/') ? msg.document : null);
  const isVideoDoc = !msg.video && Boolean(videoMedia);

  if (!isAdmin(userId) && !videoMedia && isRateLimited(userId)) return;

  const mainButtons = new Set(['🎬 Video yuborish', '📊 Mening natijam', '🏆 Reyting (Top-5)', 'ℹ️ Qoidalar', '⚙️ Admin panel']);
  if (isAdmin(userId) && adminInputState.has(userId) && (text.startsWith('/') || mainButtons.has(text))) {
    adminInputState.delete(userId);
  }

  // Admin kiritish holati (MB, soniya, kanal yoki guruh kutilayotganda)
  if (isAdmin(userId) && adminInputState.has(userId) && text && !text.startsWith('/')) {
    const mode = adminInputState.get(userId);
    if (text === '❌ Bekor qilish') {
      adminInputState.delete(userId);
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: 'Bekor qilindi.',
        reply_markup: getMainReplyKeyboard(userId)
      });
      return;
    }

    const num = Number.parseInt(text, 10);
    if (mode === 'await_mb') {
      if (!Number.isInteger(num) || num < 1 || num > 2000) {
        await tgApi('sendMessage', { chat_id: chatId, text: '⚠️ 1 dan 2000 gacha butun son kiriting (MB):' });
        return;
      }
      await collections.settings.updateOne({ _id: 'global' }, { $set: { maxSizeMb: num } });
      adminInputState.delete(userId);
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: `✅ Maksimal video hajmi <b>${num} MB</b> qilib belgilandi.`,
        parse_mode: 'HTML',
        reply_markup: getMainReplyKeyboard(userId)
      });
      return;
    }

    if (mode === 'await_sec') {
      if (!Number.isInteger(num) || num < 5 || num > 3600) {
        await tgApi('sendMessage', { chat_id: chatId, text: '⚠️ 5 dan 3600 gacha butun son kiriting (soniya):' });
        return;
      }
      await collections.settings.updateOne({ _id: 'global' }, { $set: { maxDurationSec: num } });
      adminInputState.delete(userId);
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: `✅ Maksimal video davomiyligi <b>${num} soniya</b> qilib belgilandi.`,
        parse_mode: 'HTML',
        reply_markup: getMainReplyKeyboard(userId)
      });
      return;
    }

    if (mode === 'await_channel') {
      const parsedCh = parseChannelInput(text);
      if (!parsedCh) {
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: '⚠️ Noto\'g\'ri format!\n\nOchiq kanal uchun shunchaki <code>@kanal_username</code> yuboring.\nYopiq kanal uchun: <code>-1001234567890 | Kanal nomi | https://t.me/+havola</code>',
          parse_mode: 'HTML'
        });
        return;
      }
      const settings = await getSettings();
      const filtered = (settings.channels || []).filter((c) => c.id !== parsedCh.id);
      filtered.push(parsedCh);
      await collections.settings.updateOne({ _id: 'global' }, { $set: { channels: filtered } });
      adminInputState.delete(userId);
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: `✅ Majburiy kanal qo'shildi: <b>${escapeHtml(parsedCh.title)}</b> (<code>${escapeHtml(parsedCh.id)}</code>)\n\n⚠️ Botni o'sha kanalga admin qilishni unutmang!`,
        parse_mode: 'HTML',
        reply_markup: getMainReplyKeyboard(userId)
      });
      return;
    }

    if (mode === 'await_group') {
      const parsedGroup = parseGroupInput(text);
      if (!parsedGroup) {
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: '⚠️ Noto\'g\'ri format! Guruh ID (masalan: <code>-1001234567890</code>) yoki <code>@guruh_username</code> yuboring.',
          parse_mode: 'HTML'
        });
        return;
      }
      try {
        const chatInfo = await tgApi('getChat', { chat_id: parsedGroup });
        const finalGroupId = String(chatInfo.id);
        await collections.settings.updateOne({ _id: 'global' }, { $set: { groupId: finalGroupId } });
        adminInputState.delete(userId);
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: `✅ Video guruhi saqlandi: <b>${escapeHtml(chatInfo.title || finalGroupId)}</b> (<code>${escapeHtml(finalGroupId)}</code>)`,
          parse_mode: 'HTML',
          reply_markup: getMainReplyKeyboard(userId)
        });
      } catch (err) {
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: `❌ Guruhga ulanib bo'lmadi: <code>${escapeHtml(err.message)}</code>\n\nBotni guruhga qo'shib admin qilganingizni tekshiring va qayta yuboring.`,
          parse_mode: 'HTML'
        });
      }
      return;
    }
  }

  // /id
  if (text === '/id') {
    await tgApi('sendMessage', {
      chat_id: chatId,
      text: `Sizning Telegram ID raqamingiz: <code>${userId}</code>`,
      parse_mode: 'HTML'
    });
    return;
  }

  // Admin panel tugmasi yoki /admin
  if (text === '⚙️ Admin panel' || text === '/admin') {
    if (!isAdmin(userId)) {
      await tgApi('sendMessage', { chat_id: chatId, text: '⛔ Bu bo\'lim faqat adminlar uchun.' });
      return;
    }
    await sendAdminPanel(chatId);
    return;
  }

  // Admin komandalari
  if (text.startsWith('/set_mb ') && isAdmin(userId)) {
    const val = Number.parseInt(text.slice(8).trim(), 10);
    if (!Number.isInteger(val) || val < 1 || val > 2000) {
      await tgApi('sendMessage', { chat_id: chatId, text: '⚠️ Masalan: <code>/set_mb 50</code>', parse_mode: 'HTML' });
      return;
    }
    await collections.settings.updateOne({ _id: 'global' }, { $set: { maxSizeMb: val } });
    await tgApi('sendMessage', { chat_id: chatId, text: `✅ Video hajmi limiti: <b>${val} MB</b>`, parse_mode: 'HTML' });
    return;
  }

  if (text.startsWith('/set_sec ') && isAdmin(userId)) {
    const val = Number.parseInt(text.slice(9).trim(), 10);
    if (!Number.isInteger(val) || val < 5 || val > 3600) {
      await tgApi('sendMessage', { chat_id: chatId, text: '⚠️ Masalan: <code>/set_sec 90</code>', parse_mode: 'HTML' });
      return;
    }
    await collections.settings.updateOne({ _id: 'global' }, { $set: { maxDurationSec: val } });
    await tgApi('sendMessage', { chat_id: chatId, text: `✅ Video davomiylik limiti: <b>${val} soniya</b>`, parse_mode: 'HTML' });
    return;
  }

  if (text.startsWith('/set_group ') && isAdmin(userId)) {
    const parsedGroup = parseGroupInput(text.slice(11));
    if (!parsedGroup) {
      await tgApi('sendMessage', { chat_id: chatId, text: '⚠️ Masalan: <code>/set_group -1001234567890</code>', parse_mode: 'HTML' });
      return;
    }
    await collections.settings.updateOne({ _id: 'global' }, { $set: { groupId: parsedGroup } });
    await tgApi('sendMessage', { chat_id: chatId, text: `✅ Video guruhi: <code>${escapeHtml(parsedGroup)}</code>`, parse_mode: 'HTML' });
    return;
  }

  if (text.startsWith('/reset_user ') && isAdmin(userId)) {
    const targetStr = text.slice(12).trim();
    if (!/^\d{1,20}$/.test(targetStr)) {
      await tgApi('sendMessage', { chat_id: chatId, text: '⚠️ Noto\'g\'ri ID. Masalan: <code>/reset_user 123456789</code>', parse_mode: 'HTML' });
      return;
    }
    const targetId = Number.parseInt(targetStr, 10);
    const { deletedParticipant, deletedPending } = await deleteUserSubmission(targetId);
    if (deletedParticipant || deletedPending) {
      await tgApi('sendMessage', { chat_id: chatId, text: `✅ <code>${targetId}</code> videosi o'chirildi va limiti tozalandi.`, parse_mode: 'HTML' });
    } else {
      await tgApi('sendMessage', { chat_id: chatId, text: '⚠️ Bunday ID li qatnashchi topilmadi.' });
    }
    return;
  }

  // Foydalanuvchi menyu tugmalari
  if (text === '📊 Mening natijam') {
    const p = await collections.participants.findOne({ userId });
    if (!p) {
      const pend = await collections.pending.findOne({ userId });
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: pend
          ? '⏳ Videongiz hozirda admin tasdig\'ini kutmoqda.'
          : 'Siz hali video yubormagansiz. «🎬 Video yuborish» tugmasini bosing.',
        reply_markup: pend ? getResubmitKeyboard() : getMainReplyKeyboard(userId)
      });
      return;
    }
    const stats = await getParticipantVoteStats(p.number);
    await tgApi('sendMessage', {
      chat_id: chatId,
      text:
        `🎬 Sizning tartib raqamingiz: <b>№${p.number}</b>\n` +
        `⭐ Jami ball: <b>${stats.totalScore}</b>\n` +
        `📊 O'rtacha baho: <b>${stats.avgScore.toFixed(1)}/10</b> (${stats.count} ta baho)`,
      parse_mode: 'HTML',
      reply_markup: getResubmitKeyboard()
    });
    return;
  }

  if (text === '🏆 Reyting (Top-5)') {
    const top = await getTopParticipants(5);
    if (top.length === 0) {
      await tgApi('sendMessage', { chat_id: chatId, text: 'Hali ishtirokchilar yo\'q.' });
      return;
    }
    let out = '🏆 <b>Eng ko\'p ovoz olganlar (Top-5)</b>\n\n';
    top.forEach((r, idx) => {
      const uname = r.username ? ` (@${escapeHtml(r.username)})` : '';
      out += `${idx + 1}. <b>№${r.number}</b> — ${escapeHtml(r.name)}${uname} — ⭐ <b>${r.totalScore} ball</b> (${r.avgScore.toFixed(1)}/10, ${r.votes} ta)\n`;
    });
    await tgApi('sendMessage', { chat_id: chatId, text: out, parse_mode: 'HTML' });
    return;
  }

  if (text === 'ℹ️ Qoidalar') {
    const settings = await getSettings();
    const rules =
      `ℹ️ <b>Tanlov qoidalari</b>\n\n` +
      `• Har bir ishtirokchi faqat <b>1 ta</b> video yubora oladi.\n` +
      `• Video davomiyligi: ko'pi bilan <b>${settings.maxDurationSec} soniya</b>.\n` +
      `• Video hajmi: ko'pi bilan <b>${settings.maxSizeMb} MB</b>.\n` +
      `• Kanalga obuna bo'lish majburiy.`;
    await tgApi('sendMessage', { chat_id: chatId, text: rules, parse_mode: 'HTML' });
    return;
  }

  // /start yoki "🎬 Video yuborish"
  if (text.startsWith('/start') || text === '🎬 Video yuborish') {
    const existing = await collections.participants.findOne({ userId });
    if (existing) {
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: `✅ Siz allaqachon video yuborgansiz!\nSizning guruhdagi tartib raqamingiz: <b>№${existing.number}</b>`,
        parse_mode: 'HTML',
        reply_markup: getResubmitKeyboard()
      });
      return;
    }

    const pend = await collections.pending.findOne({ userId });
    if (pend) {
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: '⏳ Videongiz hozirda admin tasdig\'ini kutmoqda.',
        reply_markup: getResubmitKeyboard()
      });
      return;
    }

    const settings = await getSettings();
    if (!settings.isOpen) {
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: '🔴 Hozirda video qabul qilish yakunlangan.',
        reply_markup: getMainReplyKeyboard(userId)
      });
      return;
    }

    const missing = await getMissingChannels(userId);
    if (missing.length > 0) {
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: '👋 Assalomu alaykum!\n\nVideo yuborish uchun avval kanal(lar)ga obuna bo\'ling va «Obunani tekshirish» tugmasini bosing:',
        reply_markup: getSubscribeKeyboard(missing)
      });
      return;
    }

    await tgApi('sendMessage', {
      chat_id: chatId,
      text: `✅ Obuna tasdiqlandi!\n\nEndi menga <b>1 ta video</b> yuboring (maksimal <b>${settings.maxDurationSec} soniya</b>, <b>${settings.maxSizeMb} MB</b> gacha).`,
      parse_mode: 'HTML',
      reply_markup: getMainReplyKeyboard(userId)
    });
    return;
  }

  // Video qabul qilish
  if (videoMedia) {
    if (processingUsers.has(userId)) return;
    processingUsers.add(userId);

    try {
      const settings = await getSettings();
      if (!settings.isOpen) {
        await tgApi('sendMessage', { chat_id: chatId, text: '🔴 Video qabul qilish yopilgan.' });
        return;
      }

      const existing = await collections.participants.findOne({ userId });
      if (existing) {
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: `❌ Har bir ishtirokchi faqat <b>1 ta</b> video yubora oladi.\nSizning tartib raqamingiz: <b>№${existing.number}</b>\n\nYangi video yuklash uchun avval oldingisini o'chiring:`,
          parse_mode: 'HTML',
          reply_markup: getResubmitKeyboard()
        });
        return;
      }

      const pend = await collections.pending.findOne({ userId });
      if (pend) {
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: '⏳ Videongiz admin tasdig\'ini kutmoqda.\n\nBoshqa video yuklash uchun oldingisini bekor qilishingiz mumkin:',
          reply_markup: getResubmitKeyboard()
        });
        return;
      }

      const missing = await getMissingChannels(userId);
      if (missing.length > 0) {
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: '⚠️ Video qabul qilinmadi!\nAvval kanal(lar)ga obuna bo\'ling, so\'ng videoni qayta yuboring:',
          reply_markup: getSubscribeKeyboard(missing)
        });
        return;
      }

      const duration = videoMedia.duration ?? 0;
      const fileSize = videoMedia.file_size ?? 0;
      const maxBytes = settings.maxSizeMb * 1024 * 1024;

      if (duration > settings.maxDurationSec) {
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: `⚠️ Video juda uzun (${duration} soniya). Maksimal ruxsat: <b>${settings.maxDurationSec} soniya</b>.`,
          parse_mode: 'HTML'
        });
        return;
      }

      if (fileSize > maxBytes) {
        const sizeMb = (fileSize / (1024 * 1024)).toFixed(1);
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: `⚠️ Video hajmi juda katta (${sizeMb} MB). Maksimal ruxsat: <b>${settings.maxSizeMb} MB</b>.`,
          parse_mode: 'HTML'
        });
        return;
      }

      const entry = {
        userId,
        name: formatUserName(user),
        username: user.username || null,
        fileId: videoMedia.file_id,
        isDocument: isVideoDoc,
        caption: msg.caption || '',
        submittedAt: new Date()
      };

      if (CONFIG.REQUIRE_ADMIN_APPROVAL) {
        await collections.pending.insertOne(entry);
        const modCaption =
          `🆕 <b>Yangi video tasdiq kutmoqda</b>\n` +
          `👤 ${escapeHtml(entry.name)}${entry.username ? ` (@${escapeHtml(entry.username)})` : ''}\n` +
          `🆔 <code>${userId}</code>` +
          (entry.caption ? `\n\n💬 ${escapeHtml(entry.caption.slice(0, 400))}` : '');

        const modKb = {
          inline_keyboard: [[
            { text: '✅ Tasdiqlash', callback_data: `mod_approve:${userId}` },
            { text: '❌ Rad etish', callback_data: `mod_reject:${userId}` }
          ]]
        };

        for (const admId of CONFIG.ADMIN_IDS) {
          tgApi(isVideoDoc ? 'sendDocument' : 'sendVideo', {
            chat_id: admId,
            [isVideoDoc ? 'document' : 'video']: entry.fileId,
            caption: modCaption,
            parse_mode: 'HTML',
            reply_markup: modKb
          }).catch((e) => console.error('Adminga yuborishda xatolik:', e.message));
        }

        await tgApi('sendMessage', {
          chat_id: chatId,
          text: '⏳ Videongiz adminga yuborildi. Tasdiqlangach guruhga raqamlab joylanadi!'
        });
      } else {
        const assignedNum = await publishVideoToGroup(entry);
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: `🎉 Videongiz qabul qilindi va guruhga <b>№${assignedNum}</b> raqami bilan joylandi!`,
          parse_mode: 'HTML',
          reply_markup: getMainReplyKeyboard(userId)
        });
      }
    } catch (err) {
      console.error('Videoni qayta ishlashda xatolik:', err.message, err.errorCode || '', err.parameters || '');
      const userMsg = isAdmin(userId)
        ? `⚠️ Xatolik yuz berdi: <code>${escapeHtml(err.message)}</code>`
        : '⚠️ Xatolik yuz berdi. Birozdan so\'ng qayta urinib ko\'ring.';
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: userMsg,
        parse_mode: isAdmin(userId) ? 'HTML' : undefined
      }).catch(() => {});

      if (!isAdmin(userId)) {
        for (const admId of CONFIG.ADMIN_IDS) {
          tgApi('sendMessage', {
            chat_id: admId,
            text: `⚠️ <b>Bot xatoligi</b> (user: <code>${userId}</code>)\nSabab: <code>${escapeHtml(err.message)}</code>`,
            parse_mode: 'HTML'
          }).catch(() => {});
        }
      }
    } finally {
      processingUsers.delete(userId);
    }
    return;
  }

  await tgApi('sendMessage', {
    chat_id: chatId,
    text: '📹 Video yuborish uchun pastdagi tugmalardan foydalaning yoki to\'g\'ridan-to\'g\'ri video tashlang.',
    reply_markup: getMainReplyKeyboard(userId)
  });
}

// -------------------- GURUH XABARLARI --------------------
async function handleGroupMessage(msg) {
  const chatId = msg.chat.id;
  const text = (msg.text ?? '').trim();

  if (text === '/id' || (botUsername && text === `/id@${botUsername}`)) {
    await tgApi('sendMessage', {
      chat_id: chatId,
      text: `Guruh ID: <code>${chatId}</code>`,
      parse_mode: 'HTML',
      reply_to_message_id: msg.message_id
    });
    return;
  }

  const settings = await getSettings();
  if (CONFIG.DELETE_DIRECT_GROUP_VIDEOS && settings.groupId && String(chatId) === String(settings.groupId) && msg.video) {
    if (msg.from && !msg.from.is_bot && !isAdmin(msg.from.id)) {
      tgApi('deleteMessage', { chat_id: chatId, message_id: msg.message_id })
        .catch((err) => console.error('Videoni o\'chirishda xatolik:', err.message));

      const mention = msg.from.username
        ? `@${escapeHtml(msg.from.username)}`
        : escapeHtml(formatUserName(msg.from));
      const botLink = botUsername ? ` (@${botUsername})` : '';

      const warn = await tgApi('sendMessage', {
        chat_id: chatId,
        text: `⚠️ ${mention}, videoni guruhga emas, bot lichkasiga${botLink} yuboring!`,
        parse_mode: 'HTML'
      }).catch(() => null);

      if (warn?.message_id) {
        setTimeout(() => {
          tgApi('deleteMessage', { chat_id: chatId, message_id: warn.message_id }).catch(() => {});
        }, 15000);
      }
    }
  }
}

// -------------------- CALLBACK QUERY --------------------
async function handleCallbackQuery(query) {
  const user = query.from;
  if (!user || user.is_bot) return;

  const data = String(query.data ?? '');
  const userId = user.id;

  if (data === 'check_sub') {
    if (isRateLimited(userId)) {
      await tgApi('answerCallbackQuery', { callback_query_id: query.id, text: '⏳ Biroz kuting...' }).catch(() => {});
      return;
    }
    const missing = await getMissingChannels(userId);
    if (missing.length > 0) {
      await tgApi('answerCallbackQuery', {
        callback_query_id: query.id,
        text: '❌ Siz hali barcha kanallarga obuna bo\'lmadingiz!',
        show_alert: true
      });
      return;
    }
    await tgApi('answerCallbackQuery', { callback_query_id: query.id, text: '✅ Obuna tasdiqlandi!' });
    const settings = await getSettings();
    const existing = await collections.participants.findOne({ userId });
    const replyText = existing
      ? `✅ Obuna tasdiqlandi! Siz allaqachon <b>№${existing.number}</b> raqami bilan video yuborgansiz.`
      : `✅ Obuna tasdiqlandi!\n\nEndi menga <b>1 ta video</b> yuboring (maksimal <b>${settings.maxDurationSec} soniya</b>, <b>${settings.maxSizeMb} MB</b>).`;

    if (query.message) {
      await tgApi('sendMessage', {
        chat_id: query.message.chat.id,
        text: replyText,
        parse_mode: 'HTML',
        reply_markup: getMainReplyKeyboard(userId)
      });
    }
    return;
  }

  // Videoni o'chirib qayta yuklash
  if (data.startsWith('resubmit:')) {
    const step = data.slice(9);
    const chatId = query.message?.chat?.id ?? userId;

    if (step === 'cancel') {
      await tgApi('answerCallbackQuery', { callback_query_id: query.id, text: 'Bekor qilindi.' }).catch(() => {});
      if (query.message) {
        await tgApi('editMessageReplyMarkup', {
          chat_id: chatId,
          message_id: query.message.message_id,
          reply_markup: { inline_keyboard: [] }
        }).catch(() => {});
      }
      return;
    }

    const settings = await getSettings();
    if (!settings.isOpen) {
      await tgApi('answerCallbackQuery', {
        callback_query_id: query.id,
        text: '🔴 Qabul yopilganligi sababli videoni o\'chirib bo\'lmaydi.',
        show_alert: true
      });
      return;
    }

    if (step === 'ask') {
      const existing = await collections.participants.findOne({ userId });
      const pend = await collections.pending.findOne({ userId });
      if (!existing && !pend) {
        await tgApi('answerCallbackQuery', {
          callback_query_id: query.id,
          text: 'Sizda faol video topilmadi. Yangi video yuborishingiz mumkin!',
          show_alert: true
        });
        return;
      }
      await tgApi('answerCallbackQuery', { callback_query_id: query.id }).catch(() => {});
      const warnText = existing
        ? `⚠️ Guruhdagi <b>№${existing.number}</b> videongiz va barcha baholari o'chiriladi.\n\nRostdan ham o'chirib qayta yuklamoqchimisiz?`
        : '⚠️ Tasdiq kutayotgan videongiz bekor qilinadi.\n\nRostdan ham o\'chirib qayta yuklamoqchimisiz?';
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: warnText,
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [[
            { text: '✅ Ha, o\'chirish', callback_data: 'resubmit:confirm' },
            { text: '❌ Yo\'q', callback_data: 'resubmit:cancel' }
          ]]
        }
      });
      return;
    }

    if (step === 'confirm') {
      if (processingUsers.has(userId)) return;
      processingUsers.add(userId);
      try {
        const { deletedParticipant, deletedPending } = await deleteUserSubmission(userId);
        if (!deletedParticipant && !deletedPending) {
          await tgApi('answerCallbackQuery', {
            callback_query_id: query.id,
            text: 'Video allaqachon o\'chirilgan.',
            show_alert: true
          });
          return;
        }
        await tgApi('answerCallbackQuery', { callback_query_id: query.id, text: '✅ Video o\'chirildi!' });
        if (query.message) {
          await tgApi('editMessageText', {
            chat_id: chatId,
            message_id: query.message.message_id,
            text: '🗑 Oldingi videongiz o\'chirildi.'
          }).catch(() => {});
        }
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: `✅ Endi yangi <b>1 ta video</b> yuborishingiz mumkin (maksimal <b>${settings.maxDurationSec} soniya</b>, <b>${settings.maxSizeMb} MB</b> gacha).`,
          parse_mode: 'HTML',
          reply_markup: getMainReplyKeyboard(userId)
        });
      } finally {
        processingUsers.delete(userId);
      }
      return;
    }
    return;
  }

  // Admin panel tugmalari
  if (data.startsWith('adm:')) {
    if (!isAdmin(userId)) {
      await tgApi('answerCallbackQuery', { callback_query_id: query.id, text: '⛔ Ruxsat yo\'q!', show_alert: true });
      return;
    }
    const action = data.slice(4);
    await tgApi('answerCallbackQuery', { callback_query_id: query.id }).catch(() => {});

    if (action === 'stats') {
      const settings = await getSettings();
      const total = await collections.participants.countDocuments();
      const pendingCount = await collections.pending.countDocuments();
      const voteCount = await collections.votes.countDocuments();
      await tgApi('sendMessage', {
        chat_id: query.message.chat.id,
        text:
          `📊 <b>Statistika</b>\n\n` +
          `📌 Holat: <b>${settings.isOpen ? '🟢 Ochiq' : '🔴 Yopiq'}</b>\n` +
          `👥 Qatnashchilar: <b>${total} ta</b>\n` +
          `⏳ Kutayotganlar: <b>${pendingCount} ta</b>\n` +
          `⭐ Baholar: <b>${voteCount} ta</b>\n` +
          `📏 Video limiti: <b>${settings.maxSizeMb} MB / ${settings.maxDurationSec} soniya</b>`,
        parse_mode: 'HTML'
      });
    } else if (action === 'top') {
      const top = await getTopParticipants(10);
      if (top.length === 0) {
        await tgApi('sendMessage', { chat_id: query.message.chat.id, text: 'Hali ishtirokchilar yo\'q.' });
        return;
      }
      let out = '🏆 <b>Top-10 ishtirokchi</b>\n\n';
      top.forEach((r, idx) => {
        const uname = r.username ? ` (@${escapeHtml(r.username)})` : '';
        out += `${idx + 1}. <b>№${r.number}</b> — ${escapeHtml(r.name)}${uname} — ⭐ <b>${r.totalScore} ball</b> (${r.avgScore.toFixed(1)}/10, ${r.votes} ta)\n`;
      });
      await tgApi('sendMessage', { chat_id: query.message.chat.id, text: out, parse_mode: 'HTML' });
    } else if (action === 'open' || action === 'close') {
      const isOpen = action === 'open';
      await collections.settings.updateOne({ _id: 'global' }, { $set: { isOpen } });
      const settings = await getSettings();
      await tgApi('editMessageReplyMarkup', {
        chat_id: query.message.chat.id,
        message_id: query.message.message_id,
        reply_markup: buildAdminInlineKeyboard(settings)
      }).catch(() => {});
      await tgApi('sendMessage', {
        chat_id: query.message.chat.id,
        text: isOpen ? '🟢 Video qabul qilish ochildi.' : '🔴 Video qabul qilish yopildi.'
      });
    } else if (action === 'set_mb') {
      adminInputState.set(userId, 'await_mb');
      await tgApi('sendMessage', {
        chat_id: query.message.chat.id,
        text: '📏 Yangi maksimal video hajmini <b>MB</b> da kiriting (masalan: <code>30</code>):',
        parse_mode: 'HTML',
        reply_markup: { keyboard: [[{ text: '❌ Bekor qilish' }]], resize_keyboard: true, one_time_keyboard: true }
      });
    } else if (action === 'set_sec') {
      adminInputState.set(userId, 'await_sec');
      await tgApi('sendMessage', {
        chat_id: query.message.chat.id,
        text: '⏱ Yangi maksimal video davomiyligini <b>soniyada</b> kiriting (masalan: <code>90</code>):',
        parse_mode: 'HTML',
        reply_markup: { keyboard: [[{ text: '❌ Bekor qilish' }]], resize_keyboard: true, one_time_keyboard: true }
      });
    } else if (action === 'set_group') {
      adminInputState.set(userId, 'await_group');
      const settings = await getSettings();
      await tgApi('sendMessage', {
        chat_id: query.message.chat.id,
        text:
          `💬 Hozirgi video guruhi: <code>${escapeHtml(settings.groupId || 'Kiritilmagan')}</code>\n\n` +
          `Yangi guruh ID sini yuboring (masalan: <code>-1001234567890</code>).\n` +
          `💡 Guruh ID sini bilish uchun botni guruhga qo'shib <code>/id</code> yozing.`,
        parse_mode: 'HTML',
        reply_markup: { keyboard: [[{ text: '❌ Bekor qilish' }]], resize_keyboard: true, one_time_keyboard: true }
      });
    } else if (action === 'pending') {
      const pendCount = await collections.pending.countDocuments();
      await tgApi('sendMessage', {
        chat_id: query.message.chat.id,
        text: `⏳ Hozirda tasdiq kutayotgan videolar soni: <b>${pendCount} ta</b>.`,
        parse_mode: 'HTML'
      });
    } else if (action === 'channels') {
      const settings = await getSettings();
      const chs = settings.channels || [];
      let chText = '📢 <b>Majburiy obuna kanallari</b>\n\n';
      const kbRows = [];
      if (chs.length === 0) {
        chText += 'Hozircha majburiy kanal yo\'q.';
      } else {
        chs.forEach((c, idx) => {
          chText += `${idx + 1}. <b>${escapeHtml(c.title)}</b> — <code>${escapeHtml(c.id)}</code>\n`;
          kbRows.push([{ text: `🗑 O'chirish: ${c.title}`, callback_data: `adm:del_ch:${idx}` }]);
        });
      }
      kbRows.push([{ text: '➕ Yangi kanal qo\'shish', callback_data: 'adm:add_ch' }]);
      await tgApi('sendMessage', {
        chat_id: query.message.chat.id,
        text: chText,
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: kbRows }
      });
    } else if (action === 'add_ch') {
      adminInputState.set(userId, 'await_channel');
      await tgApi('sendMessage', {
        chat_id: query.message.chat.id,
        text:
          '📢 Yangi majburiy kanalni yuboring:\n\n' +
          '• Ochiq kanal uchun: <code>@kanal_username</code>\n' +
          '• Yopiq kanal uchun: <code>-1001234567890 | Kanal nomi | https://t.me/+havola</code>',
        parse_mode: 'HTML',
        reply_markup: { keyboard: [[{ text: '❌ Bekor qilish' }]], resize_keyboard: true, one_time_keyboard: true }
      });
    } else if (action.startsWith('del_ch:')) {
      const idx = Number.parseInt(action.slice(7), 10);
      const settings = await getSettings();
      const chs = settings.channels || [];
      if (Number.isInteger(idx) && idx >= 0 && idx < chs.length) {
        const removed = chs.splice(idx, 1)[0];
        await collections.settings.updateOne({ _id: 'global' }, { $set: { channels: chs } });
        await tgApi('sendMessage', {
          chat_id: query.message.chat.id,
          text: `🗑 Kanal o'chirildi: <b>${escapeHtml(removed.title)}</b>`,
          parse_mode: 'HTML'
        });
      }
    }
    return;
  }

  // Baholash ma'lumoti
  if (data.startsWith('rate_info:') && CONFIG.ENABLE_VOTING) {
    const numStr = data.slice(10);
    if (!/^\d{1,10}$/.test(numStr)) return;
    const targetNum = Number.parseInt(numStr, 10);
    const stats = await getParticipantVoteStats(targetNum);
    await tgApi('answerCallbackQuery', {
      callback_query_id: query.id,
      text: `⭐ №${targetNum}: o'rtacha ${stats.avgScore.toFixed(1)}/10 (${stats.totalScore} ball, ${stats.count} ta baho). Pastdagi 1-10 tugmalardan birini bosing!`,
      show_alert: true
    }).catch(() => {});
    return;
  }

  // Baholash (1 dan 10 gacha)
  if ((data.startsWith('rate:') || data.startsWith('vote:')) && CONFIG.ENABLE_VOTING) {
    let targetNum = 0;
    let score = 10;

    if (data.startsWith('rate:')) {
      const parts = data.split(':');
      if (parts.length !== 3 || !/^\d{1,10}$/.test(parts[1]) || !/^\d{1,2}$/.test(parts[2])) return;
      targetNum = Number.parseInt(parts[1], 10);
      score = Number.parseInt(parts[2], 10);
      if (score < 1 || score > 10) return;
    } else {
      const numStr = data.slice(5);
      if (!/^\d{1,10}$/.test(numStr)) return;
      targetNum = Number.parseInt(numStr, 10);
      score = 1;
    }

    if (processingVotes.has(userId)) return;
    processingVotes.add(userId);

    try {
      if (isRateLimited(userId)) {
        await tgApi('answerCallbackQuery', { callback_query_id: query.id, text: '⏳ Sekinroq bosing.' });
        return;
      }

      const missing = await getMissingChannels(userId);
      if (missing.length > 0) {
        await tgApi('answerCallbackQuery', {
          callback_query_id: query.id,
          text: '⚠️ Baho berish uchun avval kanalga obuna bo\'ling!',
          show_alert: true
        });
        return;
      }

      const existingVote = await collections.votes.findOne({ voterId: userId, participantNumber: targetNum });
      if (existingVote) {
        await tgApi('answerCallbackQuery', {
          callback_query_id: query.id,
          text: `Siz №${targetNum} ga allaqachon ${existingVote.score ?? 1}/10 baho bergansiz!`,
          show_alert: true
        });
        return;
      }

      await collections.votes.insertOne({
        voterId: userId,
        participantNumber: targetNum,
        score,
        votedAt: new Date()
      });

      const stats = await getParticipantVoteStats(targetNum);
      await tgApi('answerCallbackQuery', {
        callback_query_id: query.id,
        text: `⭐ №${targetNum} ga ${score}/10 baho berdingiz!`
      });

      if (query.message) {
        await tgApi('editMessageReplyMarkup', {
          chat_id: query.message.chat.id,
          message_id: query.message.message_id,
          reply_markup: getVoteKeyboard(targetNum, stats)
        }).catch(() => {});
      }
    } finally {
      processingVotes.delete(userId);
    }
    return;
  }

  // Moderatsiya
  if (data.startsWith('mod_approve:') || data.startsWith('mod_reject:')) {
    if (!isAdmin(userId)) {
      await tgApi('answerCallbackQuery', { callback_query_id: query.id, text: '⛔ Ruxsat yo\'q!', show_alert: true });
      return;
    }

    const isApprove = data.startsWith('mod_approve:');
    const targetStr = data.split(':')[1] ?? '';
    if (!/^\d{1,20}$/.test(targetStr)) return;
    const targetId = Number.parseInt(targetStr, 10);

    const entry = await collections.pending.findOneAndDelete({ userId: targetId });
    if (!entry) {
      await tgApi('answerCallbackQuery', { callback_query_id: query.id, text: '⚠️ Bu ariza allaqachon ko\'rib chiqilgan.', show_alert: true });
      return;
    }

    if (isApprove) {
      try {
        const assignedNum = await publishVideoToGroup(entry);
        await tgApi('answerCallbackQuery', { callback_query_id: query.id, text: `✅ Tasdiqlandi (№${assignedNum})` });
        if (query.message) {
          await tgApi('editMessageCaption', {
            chat_id: query.message.chat.id,
            message_id: query.message.message_id,
            caption: `✅ <b>Tasdiqlandi — №${assignedNum}</b>\n👤 ${escapeHtml(entry.name)}`,
            parse_mode: 'HTML'
          }).catch(() => {});
        }
        await tgApi('sendMessage', {
          chat_id: entry.userId,
          text: `🎉 Videongiz tasdiqlandi va guruhga <b>№${assignedNum}</b> raqami bilan joylandi!`,
          parse_mode: 'HTML'
        }).catch(() => {});
      } catch (err) {
        await collections.pending.insertOne(entry).catch(() => {});
        await tgApi('answerCallbackQuery', { callback_query_id: query.id, text: `❌ Guruhga yuborishda xatolik: ${err.message}`.slice(0, 190), show_alert: true });
      }
    } else {
      await tgApi('answerCallbackQuery', { callback_query_id: query.id, text: '❌ Rad etildi' });
      if (query.message) {
        await tgApi('editMessageCaption', {
          chat_id: query.message.chat.id,
          message_id: query.message.message_id,
          caption: `❌ <b>Rad etildi</b>\n👤 ${escapeHtml(entry.name)}`,
          parse_mode: 'HTML'
        }).catch(() => {});
      }
      await tgApi('sendMessage', {
        chat_id: entry.userId,
        text: '❌ Kechirasiz, videongiz admin tomonidan rad etildi. Qoidalarga mos boshqa video yuborishingiz mumkin.'
      }).catch(() => {});
    }
  }
}

// -------------------- VEB ADMIN PANEL (XAVFSIZ SESSIYA) --------------------
function signToken(payload) {
  const data = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(data).digest('base64url');
  return `${data}.${sig}`;
}

function verifyToken(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const [data, sig] = token.split('.');
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(data).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
    if (!parsed.exp || Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return out;
}

function readFormBody(req, maxBytes = 16384) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > maxBytes) {
        req.destroy();
        reject(new Error('Body too large'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      resolve(new URLSearchParams(Buffer.concat(chunks).toString('utf8')));
    });
    req.on('error', reject);
  });
}

function renderLoginPage(errorMsg = '') {
  return `<!doctype html>
<html lang="uz"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Admin Panel — Kirish</title>
<style>
body{font-family:system-ui,-apple-system,sans-serif;background:#0f172a;color:#f8fafc;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}
.card{background:#1e293b;padding:28px;border-radius:14px;width:100%;max-width:360px;box-shadow:0 10px 30px rgba(0,0,0,.35)}
h1{font-size:20px;margin:0 0 16px}
input{width:100%;box-sizing:border-box;padding:11px 12px;border-radius:8px;border:1px solid #334155;background:#0f172a;color:#fff;margin-bottom:12px;font-size:15px}
button{width:100%;padding:11px;border:0;border-radius:8px;background:#3b82f6;color:#fff;font-weight:600;font-size:15px;cursor:pointer}
.err{background:#7f1d1d;color:#fecaca;padding:8px 10px;border-radius:8px;font-size:13px;margin-bottom:12px}
</style></head><body>
<form class="card" method="POST" action="/admin/login">
<h1>⚙️ Video Bot Admin</h1>
${errorMsg ? `<div class="err">${escapeHtml(errorMsg)}</div>` : ''}
<input type="password" name="password" placeholder="Admin parol" required autofocus>
<button type="submit">Kirish</button>
</form></body></html>`;
}

async function renderAdminDashboard() {
  const settings = await getSettings();
  const list = await getTopParticipants(200);
  const totalVotes = await collections.votes.countDocuments();
  const pendingCount = await collections.pending.countDocuments();

  const channels = settings.channels || [];
  const channelsHtml = channels.map((c, idx) => `
    <tr>
      <td><b>${escapeHtml(c.title)}</b></td>
      <td><code>${escapeHtml(c.id)}</code></td>
      <td><a href="${escapeHtml(c.url)}" target="_blank" style="color:#60a5fa">${escapeHtml(c.url)}</a></td>
      <td>
        <form method="POST" action="/admin/channels/delete" style="margin:0">
          <input type="hidden" name="idx" value="${idx}">
          <button type="submit" class="btn-sm btn-danger">O'chirish</button>
        </form>
      </td>
    </tr>`).join('');

  const rowsHtml = list.map((p) => `
    <tr>
      <td><b>№${p.number}</b></td>
      <td>${escapeHtml(p.name)}</td>
      <td>${p.username ? '@' + escapeHtml(p.username) : '—'}</td>
      <td><code>${p.userId}</code></td>
      <td>⭐ ${p.totalScore} ball (${p.avgScore.toFixed(1)}/10, ${p.votes} ta)</td>
      <td>
        <form method="POST" action="/admin/reset" style="margin:0">
          <input type="hidden" name="userId" value="${p.userId}">
          <button type="submit" class="btn-sm">Tozalash</button>
        </form>
      </td>
    </tr>`).join('');

  return `<!doctype html>
<html lang="uz"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Admin Panel — Video Limit Bot</title>
<style>
body{font-family:system-ui,-apple-system,sans-serif;background:#0f172a;color:#e2e8f0;margin:0;padding:24px}
.wrap{max-width:980px;margin:0 auto}
.top{display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px;margin-bottom:20px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px;margin-bottom:20px}
.stat{background:#1e293b;padding:16px;border-radius:12px}
.stat b{font-size:24px;display:block;margin-top:4px;color:#fff}
.panel{background:#1e293b;padding:18px;border-radius:12px;margin-bottom:20px}
.row{display:flex;gap:12px;flex-wrap:wrap;align-items:flex-end}
label{font-size:13px;color:#94a3b8;display:block;margin-bottom:4px}
input[type=number]{padding:9px 10px;border-radius:8px;border:1px solid #334155;background:#0f172a;color:#fff;width:130px}
button,.btn{padding:9px 14px;border:0;border-radius:8px;background:#3b82f6;color:#fff;font-weight:600;cursor:pointer;text-decoration:none;font-size:14px}
.btn-danger{background:#dc2626}.btn-ok{background:#16a34a}.btn-sm{padding:5px 10px;font-size:12px;background:#475569}
table{width:100%;border-collapse:collapse;font-size:14px}
th,td{padding:10px;border-bottom:1px solid #334155;text-align:left}
th{color:#94a3b8;font-weight:600}
</style></head><body>
<div class="wrap">
  <div class="top">
    <h1 style="margin:0;font-size:22px">⚙️ Video Limit Bot (${botUsername ? '@' + escapeHtml(botUsername) : 'Bot'})</h1>
    <div style="display:flex;gap:8px">
      <a class="btn" href="/admin/export.csv">📥 CSV yuklash</a>
      <form method="POST" action="/admin/logout" style="margin:0"><button class="btn-sm" type="submit">Chiqish</button></form>
    </div>
  </div>

  <div class="grid">
    <div class="stat">Qabul holati<b>${settings.isOpen ? '🟢 Ochiq' : '🔴 Yopiq'}</b></div>
    <div class="stat">Qatnashchilar<b>${list.length} ta</b></div>
    <div class="stat">Jami baholar<b>${totalVotes} ta</b></div>
    <div class="stat">Kutayotganlar<b>${pendingCount} ta</b></div>
  </div>

  <div class="panel">
    <h2 style="margin:0 0 12px;font-size:16px">📏 Video cheklovlari va holat</h2>
    <div class="row">
      <form method="POST" action="/admin/settings" class="row">
        <div>
          <label>Maksimal hajm (MB)</label>
          <input type="number" name="maxSizeMb" min="1" max="2000" value="${settings.maxSizeMb}" required>
        </div>
        <div>
          <label>Maksimal davomiylik (soniya)</label>
          <input type="number" name="maxDurationSec" min="5" max="3600" value="${settings.maxDurationSec}" required>
        </div>
        <div>
          <label>Video guruhi (GROUP_ID)</label>
          <input type="text" name="groupId" placeholder="-100..." value="${escapeHtml(settings.groupId || '')}" style="padding:9px 10px;border-radius:8px;border:1px solid #334155;background:#0f172a;color:#fff;width:180px">
        </div>
        <button type="submit">💾 Saqlash</button>
      </form>
      <form method="POST" action="/admin/toggle" style="margin:0">
        <button type="submit" class="${settings.isOpen ? 'btn-danger' : 'btn-ok'}">
          ${settings.isOpen ? '🔴 Qabulni yopish' : '🟢 Qabulni ochish'}
        </button>
      </form>
    </div>
  </div>

  <div class="panel" style="overflow-x:auto">
    <h2 style="margin:0 0 12px;font-size:16px">📢 Majburiy obuna kanallari</h2>
    <form method="POST" action="/admin/channels/add" class="row" style="margin-bottom:14px">
      <div>
        <label>Kanal ID yoki @username</label>
        <input type="text" name="id" placeholder="@kanal yoki -100..." required style="padding:9px 10px;border-radius:8px;border:1px solid #334155;background:#0f172a;color:#fff;width:190px">
      </div>
      <div>
        <label>Kanal nomi</label>
        <input type="text" name="title" placeholder="Asosiy kanal" style="padding:9px 10px;border-radius:8px;border:1px solid #334155;background:#0f172a;color:#fff;width:170px">
      </div>
      <div>
        <label>Havola (ixtiyoriy, @ bo'lsa)</label>
        <input type="text" name="url" placeholder="https://t.me/..." style="padding:9px 10px;border-radius:8px;border:1px solid #334155;background:#0f172a;color:#fff;width:210px">
      </div>
      <button type="submit">➕ Qo'shish</button>
    </form>
    <table>
      <thead><tr><th>Nomi</th><th>ID</th><th>Havola</th><th>Amal</th></tr></thead>
      <tbody>${channelsHtml || '<tr><td colspan="4">Majburiy kanal qo\'shilmagan</td></tr>'}</tbody>
    </table>
  </div>

  <div class="panel" style="overflow-x:auto">
    <h2 style="margin:0 0 12px;font-size:16px">👥 Qatnashchilar ro'yxati</h2>
    <table>
      <thead><tr><th>№</th><th>Ism</th><th>Username</th><th>User ID</th><th>Baho</th><th>Amal</th></tr></thead>
      <tbody>${rowsHtml || '<tr><td colspan="6">Hali qatnashchilar yo\'q</td></tr>'}</tbody>
    </table>
  </div>
</div></body></html>`;
}

// -------------------- HTTP SERVER (RENDER.COM + WEB ADMIN) --------------------
const startedAt = Date.now();
let httpServer = null;

function startHttpServer() {
  httpServer = http.createServer(async (req, res) => {
    try {
      const urlPath = (req.url || '/').split('?')[0];

      // Health check (Render.com)
      if (req.method === 'GET' && (urlPath === '/' || urlPath === '/health')) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({
          ok: true,
          status: 'running',
          bot: botUsername ? `@${botUsername}` : 'starting',
          uptimeSec: Math.floor((Date.now() - startedAt) / 1000)
        }));
        return;
      }

      // Admin login
      if (req.method === 'POST' && urlPath === '/admin/login') {
        const form = await readFormBody(req);
        const pass = form.get('password') || '';
        const a = Buffer.from(pass);
        const b = Buffer.from(CONFIG.ADMIN_PASSWORD);
        if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
          const token = signToken({ admin: true, exp: Date.now() + 24 * 3600 * 1000 });
          res.writeHead(302, {
            Location: '/admin',
            'Set-Cookie': `adm_sess=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=86400`
          });
          res.end();
          return;
        }
        res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(renderLoginPage('Parol noto\'g\'ri!'));
        return;
      }

      if (req.method === 'POST' && urlPath === '/admin/logout') {
        res.writeHead(302, {
          Location: '/admin',
          'Set-Cookie': 'adm_sess=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0'
        });
        res.end();
        return;
      }

      // Admin auth check
      if (urlPath.startsWith('/admin')) {
        const cookies = parseCookies(req);
        const sess = verifyToken(cookies.adm_sess);
        if (!sess) {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(renderLoginPage());
          return;
        }

        if (req.method === 'GET' && urlPath === '/admin') {
          const html = await renderAdminDashboard();
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(html);
          return;
        }

        if (req.method === 'GET' && urlPath === '/admin/export.csv') {
          const list = await getTopParticipants(5000);
          let csv = 'Raqam,Ism,Username,UserID,JamiBall,OrtachaBaho,BaholarSoni\n';
          for (const p of list) {
            const safeName = `"${String(p.name).replaceAll('"', '""')}"`;
            csv += `${p.number},${safeName},${p.username || ''},${p.userId},${p.totalScore},${p.avgScore},${p.votes}\n`;
          }
          res.writeHead(200, {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': 'attachment; filename="participants.csv"'
          });
          res.end(csv);
          return;
        }

        if (req.method === 'POST' && urlPath === '/admin/settings') {
          const form = await readFormBody(req);
          const mb = Number.parseInt(form.get('maxSizeMb') || '', 10);
          const sec = Number.parseInt(form.get('maxDurationSec') || '', 10);
          const rawGroup = (form.get('groupId') || '').trim();
          const parsedGroup = rawGroup ? parseGroupInput(rawGroup) : '';
          if (Number.isInteger(mb) && mb >= 1 && mb <= 2000 && Number.isInteger(sec) && sec >= 5 && sec <= 3600) {
            const updateFields = { maxSizeMb: mb, maxDurationSec: sec };
            if (parsedGroup !== null) {
              updateFields.groupId = parsedGroup;
            }
            await collections.settings.updateOne({ _id: 'global' }, { $set: updateFields });
          }
          res.writeHead(302, { Location: '/admin' });
          res.end();
          return;
        }

        if (req.method === 'POST' && urlPath === '/admin/toggle') {
          const settings = await getSettings();
          await collections.settings.updateOne({ _id: 'global' }, { $set: { isOpen: !settings.isOpen } });
          res.writeHead(302, { Location: '/admin' });
          res.end();
          return;
        }

        if (req.method === 'POST' && urlPath === '/admin/channels/add') {
          const form = await readFormBody(req);
          const rawId = (form.get('id') || '').trim();
          const rawTitle = (form.get('title') || '').trim();
          const rawUrl = (form.get('url') || '').trim();
          const parsedCh = parseChannelInput(`${rawId} | ${rawTitle || rawId} | ${rawUrl}`);
          if (parsedCh) {
            const settings = await getSettings();
            const filtered = (settings.channels || []).filter((c) => c.id !== parsedCh.id);
            filtered.push(parsedCh);
            await collections.settings.updateOne({ _id: 'global' }, { $set: { channels: filtered } });
          }
          res.writeHead(302, { Location: '/admin' });
          res.end();
          return;
        }

        if (req.method === 'POST' && urlPath === '/admin/channels/delete') {
          const form = await readFormBody(req);
          const idx = Number.parseInt(form.get('idx') || '', 10);
          const settings = await getSettings();
          const chs = settings.channels || [];
          if (Number.isInteger(idx) && idx >= 0 && idx < chs.length) {
            chs.splice(idx, 1);
            await collections.settings.updateOne({ _id: 'global' }, { $set: { channels: chs } });
          }
          res.writeHead(302, { Location: '/admin' });
          res.end();
          return;
        }

        if (req.method === 'POST' && urlPath === '/admin/reset') {
          const form = await readFormBody(req);
          const uidStr = form.get('userId') || '';
          if (/^\d{1,20}$/.test(uidStr)) {
            const uid = Number.parseInt(uidStr, 10);
            await deleteUserSubmission(uid);
          }
          res.writeHead(302, { Location: '/admin' });
          res.end();
          return;
        }
      }

      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
    } catch (err) {
      console.error('HTTP xatolik:', err.message);
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Internal Server Error');
    }
  });

  httpServer.listen(CONFIG.PORT, '0.0.0.0', () => {
    console.log(`🌐 HTTP server va Veb Admin Panel port ${CONFIG.PORT} da ishga tushdi`);
  });
}

// -------------------- LONG POLLING --------------------
let offset = 0;
let isRunning = true;

async function processUpdate(update) {
  try {
    if (update.callback_query) {
      await handleCallbackQuery(update.callback_query);
    } else if (update.message) {
      const type = update.message.chat?.type;
      if (type === 'private') {
        await handlePrivateMessage(update.message);
      } else if (type === 'group' || type === 'supergroup') {
        await handleGroupMessage(update.message);
      }
    }
  } catch (err) {
    console.error('Update qayta ishlashda xatolik:', err.message);
  }
}

async function main() {
  if (!CONFIG.BOT_TOKEN) {
    console.error('❌ BOT_TOKEN kiritilmagan!');
    process.exit(1);
  }

  await initMongo();
  startHttpServer();

  const me = await tgApi('getMe', {});
  botUsername = me.username || '';
  console.log(`✅ Bot ishga tushdi: @${botUsername} (Node.js ${process.version})`);

  const initSettings = await getSettings();
  if (!initSettings.groupId || initSettings.groupId === '-1001234567890') {
    console.warn('⚠️ DIQQAT: GROUP_ID sozlanmagan! Videolar guruhga yuborilmaydi.');
  } else {
    try {
      const grp = await tgApi('getChat', { chat_id: initSettings.groupId });
      console.log(`✅ Video guruhi ulandi: ${grp.title || grp.id} (${grp.id})`);
    } catch (e) {
      console.error(`⚠️ GURUHNI TEKSHIRISHDA XATOLIK (${initSettings.groupId}): ${e.message}`);
    }
  }

  while (isRunning) {
    try {
      const updates = await tgApi('getUpdates', {
        offset,
        timeout: 25,
        allowed_updates: ['message', 'callback_query']
      }, 35000);

      for (const upd of updates) {
        offset = upd.update_id + 1;
        await processUpdate(upd);
      }
    } catch (err) {
      console.error('Polling xatoligi:', err.message);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

async function shutdown() {
  isRunning = false;
  if (httpServer) httpServer.close();
  if (mongoClient) await mongoClient.close().catch(() => {});
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

main().catch((err) => {
  console.error('❌ Ishga tushishda xatolik:', err.message);
  process.exit(1);
});
