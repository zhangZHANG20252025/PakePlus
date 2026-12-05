// KCE Chat 2.0 — 应用主逻辑（实时通信全部基于 Supabase Realtime，无轮询）
import {
  CONFIG, APP_VERSION, EMOJIS, $, el, escapeHtml, initials, uidShort, formatTime, dayLabel,
  isSameDay, toast, avatarHtml
} from './config.js';
import { api, supabase } from './db.js';

const state = {
  appVersion: APP_VERSION, // 运行时由 version.json 覆盖，发布时只需改该文件
  user: null,
  profile: null,
  profiles: new Map(),
  userOrder: new Map(), // 真人注册顺序：user_id -> 序号
  botOrder: new Map(),  // 机器人注册顺序：bot_id -> 序号（与真人分开）
  feedPosts: [],
  openPostComments: new Set(),
  postComments: new Map(), // postId -> 评论数组
  postCommentsLoading: new Set(),
  postReplyTo: new Map(), // postId -> { id, name }
  postLikePending: new Set(),
  commentLikePending: new Set(),
  bots: [],
  rooms: [],
  activeRoomId: null,
  messages: [],
  lastMessages: new Map(),
  friends: [],
  requests: [],
  notices: [],
  unread: {},
  presence: new Set(),
  roomSearch: '',
  msgSearch: '',
  memberSearch: '',
  memberSearchRoom: null,
  botSearch: '',
  botSearchRoom: null,
  attachment: null,
  uploads: new Map(), // 正在上传的附件：id -> { name, loaded, total, controller }
  quote: null,
  pendingMentions: new Set(), // 输入框里当前 @ 到的用户 ID
  sentIds: new Set(),
  deletedIds: new Set(),
  pendingAvatarUrl: null,
  dmRooms: new Map(),
  dmCreating: new Set(),     // 正在自动创建的私聊，避免 realtime 重复触发
  dmPromises: new Map(),     // 同一好友的「查或建」共享 Promise，避免并发重复建房
  messageCache: new Map(),
  unreadIds: new Map(),
  noticeDismissed: new Set(),
  wallet: null,              // 文件传输凭证 / P币钱包
  packets: new Map(),        // P币红包状态：packetId -> { total, claims, ... }
  packetPending: new Set(),  // 正在拉取的红包，避免并发重复请求
  sparks: new Map(),         // 火花图谱：userId -> 私聊消息数
  sparkLoaded: false,
  sparkView: { x: 0, y: 0, scale: 1 }, // 图谱平移缩放
  messageLoading: null,      // 正在加载消息的房间，避免先闪「还没有消息」
  messageLoadError: new Map(), // 加载失败时显示重试，而不是误判为空会话
  sending: false             // 正在上传/发送消息，避免重复点击
};

let channels = [];
let modalActions = {};
let profileCardId = null;
let profilePageId = null;
let homeCoverDraft = 'aurora';
let presenceDraft = 'online';
let ledgerRows = [];
let ledgerLoaded = false;
let ledgerLoading = false;
let feedLoaded = false;
const FEED_CACHE_KEY = 'kce_feed_cache_v1';

function readFeedCache() {
  try {
    const arr = JSON.parse(localStorage.getItem(FEED_CACHE_KEY) || '[]');
    return Array.isArray(arr) ? arr : [];
  } catch (_) { return []; }
}
function writeFeedCache(posts) {
  try { localStorage.setItem(FEED_CACHE_KEY, JSON.stringify((posts || []).slice(0, 30))); }
  catch (_) { /* 缓存满了不影响动态功能 */ }
}
function feedSkeletonHtml() {
  return Array.from({ length: 3 }, () => `<div class="feed-card feed-skeleton">
    <div class="feed-head"><span class="sk-avatar"></span><div class="sk-lines"><span></span><span></span></div></div>
    <div class="sk-text"></div><div class="sk-image"></div>
  </div>`).join('');
}
let botsLoaded = false;
const BOTS_CACHE_PREFIX = 'kce_bots_cache_v1:';
function readBotsCache(userId) {
  try {
    const arr = JSON.parse(localStorage.getItem(BOTS_CACHE_PREFIX + userId) || '[]');
    return Array.isArray(arr) ? arr : [];
  } catch (_) { return []; }
}
function writeBotsCache(userId, bots) {
  try { localStorage.setItem(BOTS_CACHE_PREFIX + userId, JSON.stringify(bots || [])); }
  catch (_) { /* 缓存失败不影响机器人功能 */ }
}
function removeBotFromLocalRooms(botId) {
  if (!botId) return;
  // 服务端 kce_delete_bot 已把机器人从所有房间移除；这里同步本地房间，避免群成员列表要等刷新才消失
  state.rooms.forEach(r => {
    if (Array.isArray(r.members)) r.members = r.members.filter(id => id !== botId);
  });
  state.presence.delete(botId);
  state.bots = (state.bots || []).filter(b => b.id !== botId);
  if (state.user) writeBotsCache(state.user.id, state.bots);
  renderRooms();
  if (state.activeRoomId) renderAside();
}
function botSkeletonHtml() {
  return Array.from({ length: 2 }, () => `<div class="bot-card bot-skeleton">
    <span class="sk-bot-avatar"></span>
    <div class="bot-main"><span class="sk-line w40"></span><span class="sk-line w70"></span><span class="sk-line w100"></span></div>
  </div>`).join('');
}
let feedPicks = { editingId: null, images: [], files: [] };
let profilePosts = [];
let feedDownload = { active: false, id: null, name: '', loaded: 0, total: 0, stopped: false };
const MESSAGE_SOUND_KEY = 'kce_message_sound';
let audioCtx = null;

function messageSoundEnabled() {
  try { return localStorage.getItem(MESSAGE_SOUND_KEY) !== '0'; }
  catch (_) { return true; }
}
// 用 Web Audio 合成两声轻提示，无需额外音频资源；浏览器禁用音频时静默降级
function playMessageSound(force = false) {
  if (!force && !messageSoundEnabled()) return;
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    if (!audioCtx) audioCtx = new Ctx();
    if (audioCtx.state === 'suspended') void audioCtx.resume().catch(() => {});
    const now = audioCtx.currentTime;
    [0, 0.09].forEach((offset, i) => {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = 'sine';
      osc.frequency.value = i ? 1174.66 : 880;
      gain.gain.setValueAtTime(0, now + offset);
      gain.gain.linearRampToValueAtTime(0.12, now + offset + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + offset + 0.16);
      osc.connect(gain).connect(audioCtx.destination);
      osc.start(now + offset);
      osc.stop(now + offset + 0.18);
    });
  } catch (_) { /* 音频不可用时不影响消息功能 */ }
}

// @提醒：三音上行铃声，和普通新消息的两音提示明显不同
function playMentionSound(force = false) {
  if (!force && !messageSoundEnabled()) return;
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    if (!audioCtx) audioCtx = new Ctx();
    if (audioCtx.state === 'suspended') void audioCtx.resume().catch(() => {});
    const now = audioCtx.currentTime;
    [659.25, 880, 1174.66].forEach((freq, i) => {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = 'triangle';
      osc.frequency.value = freq;
      const at = now + i * 0.13;
      gain.gain.setValueAtTime(0, at);
      gain.gain.linearRampToValueAtTime(0.14, at + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.22);
      osc.connect(gain).connect(audioCtx.destination);
      osc.start(at);
      osc.stop(at + 0.24);
    });
  } catch (_) { /* 音频不可用时不影响消息功能 */ }
}

/* ===== 未读 / 提示数量统一维护 =====
   用消息 ID 集合作为唯一来源：重复事件不会重复计数，消息被删除时数量同步减少。 */
function ensureUnreadSet(roomId) {
  let set = state.unreadIds.get(roomId);
  if (!set) { set = new Set(); state.unreadIds.set(roomId, set); }
  return set;
}
function syncUnread(roomId) {
  const set = state.unreadIds.get(roomId);
  const n = set ? set.size : 0;
  if (n) state.unread[roomId] = n;
  else {
    delete state.unread[roomId];
    state.unreadIds.delete(roomId);
  }
}
function markRoomRead(roomId) {
  state.unreadIds.delete(roomId);
  delete state.unread[roomId];
}
function addUnreadMessage(roomId, messageId) {
  if (!roomId || !messageId) return;
  ensureUnreadSet(roomId).add(messageId);
  syncUnread(roomId);
}
function removeUnreadMessage(roomId, messageId) {
  const set = state.unreadIds.get(roomId);
  if (!set || !set.delete(messageId)) return;
  syncUnread(roomId);
}
function unreadTotal() {
  const valid = new Set(state.rooms.map(r => r.id));
  let total = 0;
  state.unreadIds.forEach((set, roomId) => {
    if (roomId === state.activeRoomId || !valid.has(roomId)) return;
    total += set.size;
  });
  return total;
}
function incomingRequestCount() {
  const seen = new Set();
  return state.requests.filter(r => {
    if (r.status !== 'pending' || r.to_user !== state.user?.id || seen.has(r.id)) return false;
    seen.add(r.id);
    return true;
  }).length;
}

/* ========================= 启动 ========================= */
function init() {
  applyTheme(getThemePref());
  initDownloadDirUI();
  initUpdateUI();
  initWindowControls();
  bindEvents();
  buildEmojiPanel();
  void boot();
}

async function boot() {
  try {
    const profile = await api.restoreSession();
    if (profile) {
      await signedIn(profile);
      if (profile.offline) toast('网络异常，已使用本地登录状态', 'err');
      return;
    }
    // 未登录或账号已失效：回登录页，不在主界面闪现「未登录」占位
    window.location.replace('login.html');
  } catch (err) {
    console.warn('启动校验失败', err);
    // 网络异常但有本地会话：继续进聊天，不把用户踢回登录页
    const cached = api.cachedSession();
    if (cached) {
      await signedIn(cached);
      toast('网络异常，已使用本地登录状态', 'err');
      return;
    }
    signedOut();
    window.location.replace('login.html');
  }
}

async function signedIn(user) {
  state.user = user;
  state.profile = user;
  state.profiles.set(user.id, user);
  // 先用机器人缓存，保证大厅成员列表不会把已删除的机器人资料当成成员
  state.bots = readBotsCache(user.id);
  // 后台校正机器人列表，不阻塞首屏；删除后残留的缓存会在这里被清掉
  void api.listBots(user.id).then(bots => {
    state.bots = bots;
    writeBotsCache(user.id, bots);
    if (state.activeRoomId) renderAside();
  }).catch(() => {});
  // 尽早建立实时订阅，避免加载期间的改动丢失
  subscribeRealtime();
  try {
    // 房间/好友/申请/公告、全部用户资料并行拉取，缩短首屏等待
    await Promise.all([loadCoreData(), loadAllProfiles(), loadWallet()]);
    // 清理历史遗留的重复私聊（同一对用户的多个房间合并为最早那个）
    try {
      const deduped = await api.dedupeDms(user.id);
      if (deduped?.merged) await loadCoreData();
    } catch (err) { console.warn('私聊去重失败', err); }
    // 已有好友自动补齐私聊会话，会话栏不会只剩群聊
    void ensureDmRooms();
    if (!state.rooms.some(r => r.id === state.activeRoomId)) {
      state.activeRoomId = state.rooms[0]?.id || null;
    }
    if (state.activeRoomId) await loadMessages(state.activeRoomId);
  } catch (err) {
    console.warn('加载数据失败', err);
    toast('加载失败：' + err.message, 'err');
  }
  renderAll();
  void maybeCleanupExpiredFiles();
}

// 过期文件清理：每小时最多执行一次，后台进行，避免影响首屏
async function maybeCleanupExpiredFiles() {
  const KEY = 'kce_last_cleanup';
  try {
    const last = Number(localStorage.getItem(KEY) || 0);
    if (Date.now() - last < 60 * 60 * 1000) return;
    const res = await api.cleanupExpiredFiles();
    localStorage.setItem(KEY, String(Date.now()));
    if (res && (res.files > 0 || res.images > 0)) {
      // 清理了文件则刷新当前会话，让占位立即生效
      if (state.activeRoomId) void loadMessages(state.activeRoomId);
    }
  } catch (_) { /* 清理失败不影响使用 */ }
}

function signedOut() {
  unsubscribeAll();
  Object.assign(state, {
    user: null, profile: null, rooms: [], activeRoomId: null, messages: [],
    lastMessages: new Map(), friends: [], requests: [], notices: [],
    unread: {}, presence: new Set(), attachment: null, uploads: new Map(), pendingAvatarUrl: null, quote: null
  });
  state.sentIds = new Set();
  state.deletedIds = new Set();
  state.profiles = new Map();
  state.userOrder = new Map();
  state.botOrder = new Map();
  state.dmRooms = new Map();
  state.dmPromises = new Map();
  state.dmCreating.clear();
  state.messageCache = new Map();
  state.unreadIds = new Map();
  state.packets = new Map();
  state.packetPending = new Set();
  $('titlebarUser').hidden = true;
  $('logoutBtn').hidden = true;
  $('meAvatar').classList.add('hide');
  $('settingsAvatar').classList.add('hide');
  $('meName').textContent = '未登录';
  $('meSub').textContent = '登录后加入聊天';
  $('titleOnline').textContent = '在线';
  $('titleDot').classList.add('off');
  $('messageInput').disabled = true;
  $('sendBtn').disabled = true;
  $('sendBtn').classList.remove('ready');
  renderQuote();
  renderAll();
}

async function loadCoreData() {
  const uid = state.user.id;
  const [rooms, friends, requests, notices] = await Promise.all([
    api.fetchRooms(uid), api.fetchFriends(uid), api.fetchRequests(uid), api.fetchNotices()
  ]);
  state.rooms = rooms;
  state.friends = friends;
  state.requests = requests;
  state.notices = notices;

  const ids = new Set([uid]);
  rooms.forEach(r => (r.members || []).forEach(m => ids.add(m)));
  friends.forEach(f => { ids.add(f.user_id); ids.add(f.friend_id); });
  requests.forEach(r => { ids.add(r.from_user); ids.add(r.to_user); });
  notices.forEach(n => { if (n.created_by) ids.add(n.created_by); });
  // 合并而非覆盖：并发的 loadAllProfiles() 可能已加载全部用户，
  // 直接替换会丢掉不在房间/好友/申请列表内的历史消息发送者资料
  const profiles = await api.fetchProfiles([...ids]);
  profiles.forEach(p => state.profiles.set(p.id, p));
  if (state.profile) state.profiles.set(state.user.id, state.profile);

  const pairs = await api.fetchLastMessages(rooms.map(r => r.id)).catch(() => []);
  pairs.forEach(({ room_id, row }) => state.lastMessages.set(room_id, row));
}

async function loadAllProfiles() {
  const list = await api.fetchAllProfiles();
  state.userOrder = new Map();
  state.botOrder = new Map();
  list.forEach(p => state.profiles.set(p.id, p));
  // 机器人不占真人 ID 序号，单独按创建时间编号
  list.filter(p => !isBotProfile(p)).forEach((p, i) => state.userOrder.set(p.id, i + 1));
  list.filter(isBotProfile)
    .sort((a, b) => Date.parse(a.created_at || 0) - Date.parse(b.created_at || 0))
    .forEach((p, i) => state.botOrder.set(p.id, i + 1));
}

// 历史消息的发送者可能不在房间成员/好友列表里（例如已退出或仅在大厅发言），
// 渲染前补齐他们的资料，避免出现「用户」+ 空白红头像
async function ensureMessageProfiles(rows) {
  const missing = [...new Set((rows || []).map(m => m.user_id).filter(id => id && !state.profiles.has(id)))];
  if (!missing.length) return;
  try {
    const list = await api.fetchProfiles(missing);
    list.forEach(p => state.profiles.set(p.id, p));
  } catch (_) { /* 资料拉取失败时保留占位，不影响消息显示 */ }
}

async function loadMessages(roomId) {
  if (String(roomId).startsWith('pending:')) {
    state.messages = [];
    state.messageLoading = null;
    state.messageLoadError.delete(roomId);
    markRoomRead(roomId);
    renderMessages();
    return;
  }
  const cached = state.messageCache.get(roomId);
  if (cached && !sameMessages(state.messages, cached)) {
    state.messages = cached;
    renderMessages();
  }
  // 没有本地缓存时先显示加载态，避免把「正在读取」误显示成「还没有消息」
  if (!state.messages.length && state.activeRoomId === roomId) {
    state.messageLoading = roomId;
    state.messageLoadError.delete(roomId);
    renderMessages();
  }
  try {
    const rows = sortMessages(await api.fetchMessages(roomId));
    await ensureMessageProfiles(rows);
    await ensureRedpackets(rows);
    // 拉取期间用户刚发出的乐观消息可能还不在服务端结果里，必须保留，否则会“发出去但不显示”
    const localPending = state.messages.filter(m =>
      !rows.some(r => r.id === m.id)
      && (m.uploading || m.failed || state.sentIds.has(m.id)));
    const next = sortMessages([...rows, ...localPending]);
    state.messageCache.set(roomId, rows);
    const hadError = state.messageLoadError.has(roomId);
    state.messageLoadError.delete(roomId);
    const wasLoading = state.messageLoading === roomId;
    if (wasLoading) state.messageLoading = null;
    if (state.activeRoomId !== roomId) return;
    markRoomRead(roomId);
    updateBadges();
    if (sameMessages(state.messages, next)) {
      // 新会话没有任何消息时也会走到这里：必须重绘，否则加载占位会一直留着
      if (wasLoading || hadError) renderMessages();
      renderRooms();
      return;
    }
    state.messages = next;
    renderMessages();
    renderRooms();
  } catch (err) {
    if (state.messageLoading === roomId) state.messageLoading = null;
    state.messageLoadError.set(roomId, err?.message || '未知错误');
    if (state.activeRoomId === roomId) {
      renderMessages();
      toast('消息加载失败：' + (err?.message || '未知错误'), 'err');
    }
  }
}

// 消息时间统一按创建时间排序；同毫秒用 id 保证稳定，避免 Realtime 乱序造成错乱
function msgTime(m) {
  const t = Date.parse(m && m.created_at);
  return Number.isFinite(t) ? t : 0;
}
function compareMsg(a, b) {
  return msgTime(a) - msgTime(b) || String(a && a.id || '').localeCompare(String(b && b.id || ''));
}
function sortMessages(arr) {
  if (Array.isArray(arr)) arr.sort(compareMsg);
  return arr;
}
function insertMsgSorted(arr, msg) {
  if (!Array.isArray(arr) || !msg) return msg;
  // Realtime 推送可能早于发消息 RPC 的本地回执，同一 id 会被插入两次，
  // 这里统一去重，避免同一条红包消息在界面出现两张卡片
  if (arr.some(m => m.id === msg.id)) return msg;
  const t = msgTime(msg);
  const id = String(msg.id || '');
  let lo = 0, hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const mt = msgTime(arr[mid]);
    if (mt < t || (mt === t && String(arr[mid].id || '') <= id)) lo = mid + 1;
    else hi = mid;
  }
  arr.splice(lo, 0, msg);
  return msg;
}
// 乐观消息收到服务端回执后，用服务端时间校正本地时钟偏差
function reconcileOptimistic(msg) {
  let changed = false;
  const apply = (arr) => {
    if (!Array.isArray(arr)) return;
    const idx = arr.findIndex(m => m.id === msg.id);
    if (idx < 0) return;
    const old = arr[idx];
    // 服务端记录是最终态：上传完成后用它整体替换本地乐观消息，清掉 uploading/uploaded 标记
    if (old.created_at === msg.created_at && !old.uploading) return;
    arr[idx] = { ...msg };
    sortMessages(arr);
    changed = true;
  };
  apply(state.messages);
  const cached = state.messageCache && state.messageCache.get(msg.room_id);
  if (cached && cached !== state.messages) apply(cached);
  if (state.lastMessages && state.lastMessages.get(msg.room_id)?.id === msg.id) {
    state.lastMessages.set(msg.room_id, { ...msg });
  }
  if (changed && state.activeRoomId === msg.room_id) {
    // 只是回执校正时间，静默重绘即可；否则整屏消息重播入场动画会「闪一下」
    renderMessages(true, true);
    renderRooms();
  }
}

function sameMessages(a, b) {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((m, i) =>
    m.id === b[i].id && m.created_at === b[i].created_at && (m.content || '') === (b[i].content || ''));
}

/* ========================= Realtime（无轮询） ========================= */
function unsubscribeAll() {
  channels.forEach(c => { try { supabase.removeChannel(c); } catch (_) {} });
  channels = [];
}

function subscribeRealtime() {
  unsubscribeAll();
  const uid = state.user.id;
  const push = (channel) => { channels.push(channel); return channel; };

  // 所有会话的消息插入：客户端按当前可见会话过滤（可见性由 RLS 保证）
  push(supabase.channel('kce-messages')
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'chat_messages' }, (payload) => {
      void onMessageInsert(payload.new);
    })
    .on('postgres_changes', { event: 'DELETE', schema: 'public', table: 'chat_messages' }, (payload) => {
      void onMessageDelete(payload.old);
    }).subscribe());

  // 资料变更：昵称/头像实时同步
  push(supabase.channel('kce-profiles')
    .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'profiles' }, (payload) => {
      const p = payload.new;
      if (!p?.id) return;
      const old = state.profiles.get(p.id) || {};
      state.profiles.set(p.id, p);
      if (p.id === uid) state.profile = p;
      // 只有影响消息展示的字段变了才重绘消息；单纯 last_seen 更新不动消息区，
      // 避免新成员刚进群的系统提示刚入场就被整表重绘打断而闪烁
      const messageRelated = ['display_name', 'avatar_url', 'username', 'equip_bubble', 'equip_frame']
        .some(k => old[k] !== p[k]);
      renderProfileRefresh(messageRelated);
      if (profileCardId === p.id) renderProfileCard(p.id);
      if (profilePageId === p.id) renderProfilePage(p.id);
    })
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'profiles' }, () => {
      void loadAllProfiles();
    }).subscribe());

  // 会话变更：新建群聊 / 成员变化 / 被邀请
  push(supabase.channel('kce-rooms')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'chat_rooms' }, () => { void reloadRooms(); })
    .subscribe());

  // 好友与申请
  push(supabase.channel('kce-friends')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'chat_friends' }, () => { void reloadFriends(); })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'chat_friend_requests' }, () => { void reloadRequests(); })
    .subscribe());

  // 公告
  push(supabase.channel('kce-notices')
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'global_notices' }, () => { void reloadNotices(); })
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'chat_notices' }, () => { void reloadNotices(); })
    .subscribe());

  // 红包：有人领取或过期退款时，静默刷新卡片状态（不重播消息入场动画）
  let rpTimer = null;
  const onPacketChange = () => {
    clearTimeout(rpTimer);
    rpTimer = setTimeout(() => {
      if (!state.messages.some(m => m.kind === 'redpacket')) return;
      void refreshRedpacketStates();
    }, 180);
  };
  push(supabase.channel('kce-redpackets')
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'kce_redpacket_claims' }, onPacketChange)
    .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'kce_redpackets' }, onPacketChange)
    .subscribe());

  // 在线状态：Realtime Presence，不写库、不轮询
  const presence = push(supabase.channel('kce-presence', { config: { presence: { key: uid } } })
    .on('presence', { event: 'sync' }, () => {
      state.presence = new Set(Object.keys(presence.presenceState()));
      updateOnline();
      const missing = [...state.presence].filter(id => !state.profiles.has(id));
      if (missing.length) {
        void api.fetchProfiles(missing).then(list => {
          list.forEach(p => state.profiles.set(p.id, p));
          renderMembers();
        }).catch(() => {});
      }
      renderRooms();
      renderRoomHeader();
      renderFriends();
      renderMembers();
    }));
  presence.subscribe(async (status) => {
    if (status === 'SUBSCRIBED') {
      await presence.track({ uid, name: state.profile?.display_name || state.user.email, at: Date.now() });
    }
  });
}

// 禁言/解除禁言的系统提示到达时，立即向服务端拉取最新房间状态并刷新输入栏，
// 不依赖 chat_rooms 的 Realtime UPDATE（该事件可能被 RLS 或网络延迟挡掉）
let muteStateTimer = null;
function scheduleMuteStateRefresh() {
  clearTimeout(muteStateTimer);
  muteStateTimer = setTimeout(async () => {
    if (!state.user) return;
    try {
      const rooms = await api.fetchRooms(state.user.id);
      const pending = state.rooms.filter(r => r.pending);
      state.rooms = [...pending, ...rooms];
      syncSendState();
      renderRooms();
      renderAside();
      // 头衔/角色变化后刷新当前消息，让气泡上方的徽章立即更新
      if (state.activeRoomId) renderMessages(true, true);
    } catch (err) { console.warn('刷新群成员状态失败', err); }
  }, 120);
}

async function reloadRooms() {
  if (!state.user) return;
  try {
    const previousRoom = state.activeRoomId;
    const rooms = await api.fetchRooms(state.user.id);
    const pending = state.rooms.filter(r => r.pending);
    state.rooms = [...pending, ...rooms];
    const ids = new Set();
    rooms.forEach(r => (r.members || []).forEach(m => ids.add(m)));
    state.dmRooms = new Map();
    state.dmPromises = new Map();
    rooms.filter(r => r.kind === 'dm').forEach(r => {
      const peer = (r.members || []).find(m => m !== state.user.id);
      if (peer) state.dmRooms.set(peer, r);
    });
    const validIds = new Set([...rooms.map(r => r.id), ...pending.map(r => r.id)]);
    state.messageCache.forEach((_, id) => { if (!validIds.has(id)) state.messageCache.delete(id); });
    state.lastMessages.forEach((_, id) => { if (!validIds.has(id)) state.lastMessages.delete(id); });
    Object.keys(state.unread).forEach(id => { if (!validIds.has(id)) markRoomRead(id); });
    state.unreadIds.forEach((_, id) => { if (!validIds.has(id)) markRoomRead(id); });
    const [fresh, last] = await Promise.all([
      api.fetchProfiles([...ids]),
      Promise.all(rooms.map(r => api.fetchMessages(r.id, 1).catch(() => [])))
    ]);
    fresh.forEach(p => state.profiles.set(p.id, p));
    last.forEach((rows, i) => { if (rows[0]) state.lastMessages.set(rooms[i].id, rows[0]); });
    if (!validIds.has(state.activeRoomId)) state.activeRoomId = rooms[0]?.id || null;
    if (state.activeRoomId !== previousRoom) {
      state.messages = state.activeRoomId ? (state.messageCache.get(state.activeRoomId) || []) : [];
      if (state.activeRoomId) void loadMessages(state.activeRoomId);
    }
    renderAll();
  } catch (err) { console.warn('刷新会话失败', err); }
}

async function reloadFriends() {
  if (!state.user) return;
  try {
    state.friends = await api.fetchFriends(state.user.id);
    const ids = new Set();
    state.friends.forEach(f => { ids.add(f.user_id); ids.add(f.friend_id); });
    (await api.fetchProfiles([...ids])).forEach(p => state.profiles.set(p.id, p));
    renderRooms(); renderFriends(); renderMembers();
    void ensureDmRooms();
  } catch (err) { console.warn('刷新好友失败', err); }
}

// 好友建立后自动补齐私聊会话：与点击「私聊」共享同一个查或建 Promise，
// 避免 realtime 自动创建和用户手动点击并发时生成两个相同会话。
async function ensureDmRooms() {
  if (!state.user) return;
  const uid = state.user.id;
  const peers = state.friends.map(f => f.user_id === uid ? f.friend_id : f.user_id);
  await Promise.all(peers.map(async (peerId) => {
    if (!peerId || peerId === uid) return;
    if (state.dmRooms.has(peerId) || findDmRoom(peerId)) return;
    state.dmCreating.add(peerId);
    try {
      const p = state.profiles.get(peerId);
      const room = await resolveDmRoom(peerId, p?.display_name || p?.username || '私聊');
      if (room?.id) renderRooms();
    } catch (err) {
      console.warn('自动建立私聊失败', err);
    } finally {
      state.dmCreating.delete(peerId);
    }
  }));
}

async function reloadRequests() {
  if (!state.user) return;
  try {
    state.requests = await api.fetchRequests(state.user.id);
    const ids = new Set();
    state.requests.forEach(r => { ids.add(r.from_user); ids.add(r.to_user); });
    (await api.fetchProfiles([...ids])).forEach(p => state.profiles.set(p.id, p));
    renderRequests();
  } catch (err) { console.warn('刷新申请失败', err); }
}

async function reloadNotices() {
  if (!state.user) return;
  try { state.notices = await api.fetchNotices(); renderNotices(); renderAside(); }
  catch (err) { console.warn('刷新公告失败', err); }
}

async function onMessageInsert(msg) {
  if (!state.user || !msg?.room_id) return;
  if (!state.rooms.some(r => r.id === msg.room_id)) return;
  if (state.sentIds.has(msg.id)) {
    state.sentIds.delete(msg.id);
    reconcileOptimistic(msg); // 用服务端时间校正本地乐观消息，避免时钟偏差导致排序错乱
    return;
  }
  // 同一条消息可能因为重连被重复推送；已经加载过就不再计数、不再追加
  if (state.messages.some(m => m.id === msg.id)) return;
  const cached = state.messageCache.get(msg.room_id);
  if (cached?.some(m => m.id === msg.id)) return;
  if (msg.kind === 'system') {
    // 撤回时数据库写入的系统提示：替换掉原消息位置（稳定 ID 去重）
    const originalId = msg.content?.startsWith('recall:') ? msg.content.slice(7).split('|')[0] : null;
    if (originalId) {
      const rawText = msg.content.includes('|') ? msg.content.slice(msg.content.indexOf('|') + 1) : '删除了一条消息';
      const mine = msg.user_id === state.user.id;
      replaceWithSystemMessage(msg.room_id, originalId,
        `${mine ? '你' : (state.profiles.get(msg.user_id)?.display_name || '用户')}${rawText}`,
        msg.user_id, msg.created_at);
      return;
    }
    // 群成员系统提示（退出/进入/被踢）：服务端已落库，这里正常追加显示在群里。
    // 不计未读、不弹 toast，避免系统提示污染未读数。
    state.lastMessages.set(msg.room_id, msg);
    if (cached) insertMsgSorted(cached, msg);
    if (msg.room_id === state.activeRoomId) {
      const box = $('messages');
      const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 160;
      insertMsgSorted(state.messages, msg);
      appendMessage(msg);
      if (nearBottom) scrollBottom();
    }
    // 禁言/群头衔变化：系统提示落库后，主动刷新房间状态与消息徽章
    if (String(msg.content || '').includes('禁言') || String(msg.content || '').includes('群头衔')) {
      scheduleMuteStateRefresh();
    }
    return;
  }
  if (!state.profiles.has(msg.user_id)) {
    const list = await api.fetchProfiles([msg.user_id]);
    list.forEach(p => state.profiles.set(p.id, p));
  }
  if (msg.kind === 'redpacket' && msg.packet_id) await ensureRedpackets([msg]);
  state.lastMessages.set(msg.room_id, msg);
  if (cached) insertMsgSorted(cached, msg);
  const mentioned = Array.isArray(msg.mentions)
    && msg.mentions.includes(state.user.id)
    && msg.user_id !== state.user.id;
  if (mentioned) {
    playMentionSound();
    toast('有人@了你', 'ok');
  }
  if (msg.room_id === state.activeRoomId) {
    markRoomRead(msg.room_id);
    const box = $('messages');
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 160;
    insertMsgSorted(state.messages, msg);
    appendMessage(msg);
    if (nearBottom) scrollBottom();
  } else if (msg.user_id !== state.user.id) {
    // 自己其它设备发出的消息不算未读
    addUnreadMessage(msg.room_id, msg.id);
    if (!mentioned) playMessageSound();
    const p = state.profiles.get(msg.user_id);
    const preview = msg.kind === 'redpacket'
      ? '[P币红包]'
      : msg.kind === 'text' ? decodeContent(msg.content).text.slice(0, 30) : '[附件]';
    toast(`${p?.display_name || '新消息'}：${preview}`, 'ok');
  }
  renderRooms();
  updateBadges();
}

// 在原消息位置替换为系统提示（如「你删除了一条消息」），同时同步缓存与预览
function replaceWithSystemMessage(roomId, originalId, text, userId, createdAt) {
  if (!originalId) return;
  const sysId = `sys:${originalId}`; // 稳定 ID，重复投递也只显示一条
  const row = {
    id: sysId, room_id: roomId, user_id: userId || null,
    content: text, kind: 'system', created_at: createdAt || new Date().toISOString()
  };
  if (state.activeRoomId === roomId) {
    const index = state.messages.findIndex(m => m.id === originalId);
    if (index >= 0) {
      state.messages.splice(index, 1, row);
      // 只替换这一个 DOM 节点，不重建整张列表，避免所有消息闪烁
      const node = [...document.querySelectorAll('#messages [data-id]')]
        .find(n => n.dataset.id === originalId);
      if (node) {
        const tmp = document.createElement('div');
        tmp.innerHTML = `<div class="system-msg" data-id="${sysId}">${escapeHtml(text)}</div>`;
        const replacement = tmp.firstChild;
        // 原消息先淡出，动画结束后替换为提示（提示自带淡入动画）
        node.classList.add('recalling');
        window.setTimeout(() => {
          if (node.isConnected) node.replaceWith(replacement);
        }, 180);
      }
    } else if (!state.messages.some(m => m.id === sysId)) {
      insertMsgSorted(state.messages, row);
      appendMessage(row);
    }
  }
  const cached = state.messageCache.get(roomId);
  // state.messages 可能直接引用缓存数组，避免同一数组被处理两次
  if (cached && cached !== state.messages && !cached.some(m => m.id === sysId)) {
    const ci = cached.findIndex(m => m.id === originalId);
    if (ci >= 0) cached.splice(ci, 1, row);
    else insertMsgSorted(cached, row);
  }
  // 若被撤回的是最后一条，会话列表预览改为显示提示，而不是「暂无消息」
  if (state.lastMessages.get(roomId)?.id === originalId) state.lastMessages.set(roomId, row);
  renderRooms();
  updateBadges();
}

async function onMessageDelete(old) {
  if (!old?.id || !state.user) return;
  if (state.deletedIds.has(old.id)) return; // 本地已乐观处理
  state.deletedIds.add(old.id);
  if (state.deletedIds.size > 500) {
    state.deletedIds.delete(state.deletedIds.values().next().value);
  }
  if (!state.rooms.some(r => r.id === old.room_id)) return;
  // 其它客户端收到删除事件时兜底清理对象，避免撤回方离线导致文件残留
  if (old.file_url) void api.deleteStoredFile(old.file_url);
  removeUnreadMessage(old.room_id, old.id);
  const p = state.profiles.get(old.user_id);
  const name = old.user_id === state.user.id
    ? '你'
    : (p?.display_name || p?.username || '用户');
  replaceWithSystemMessage(old.room_id, old.id, `${name}删除了一条消息`, old.user_id);
}

/* ========================= 渲染 ========================= */
// 只重绘聊天相关区域，切换会话时避免整页重排造成闪烁
function renderChatView() {
  renderHeader();
  renderRooms();
  renderMessages();
  renderRoomHeader();
  renderRoomNotice();
  renderAside();
  syncSendState();
  updateBadges();
}

function renderAll() {
  renderHeader();
  renderRooms();
  renderMessages();
  renderRoomHeader();
  renderRoomNotice();
  renderAside();
  renderFriends();
  renderRequests();
  renderNotices();
  renderSettings();
  updateBadges();
  updateOnline();
  syncSendState();
}

// 群成员操作后只刷新列表与徽章，不重绘消息区，避免跳到底部
function refreshAfterMemberChange() {
  renderRooms();
  renderAside();
  updateBadges();
  syncSendState();
}
// 群成员操作先本地生效，界面即时响应；RPC 成功后再用服务端结果校正，失败则回滚
function updateRoomLocal(roomId, patch) {
  state.rooms = state.rooms.map(r => r.id === roomId ? { ...r, ...patch } : r);
  refreshAfterMemberChange();
}
function restoreRoomLocal(snapshot) {
  if (!snapshot) return;
  state.rooms = state.rooms.map(r => r.id === snapshot.id ? snapshot : r);
  refreshAfterMemberChange();
}

// 资料实时更新（头像/头像框/气泡等）：原地静默重绘，保留消息滚动位置
function renderProfileRefresh(refreshMessages = true) {
  renderHeader();
  renderRooms();
  if (refreshMessages) renderMessages(true, true);
  renderRoomHeader();
  renderAside();
  renderFriends();
  updateBadges();
  updateOnline();
}

function renderHeader() {
  const me = state.profile;
  const signed = !!state.user;
  $('titlebarUser').hidden = !signed;
  $('logoutBtn').hidden = !signed;
  $('meAvatar').outerHTML = avatarHtml(me, 'avatar avatar-md' + (signed ? '' : ' hide')).replace('class="', 'id="meAvatar" class="');
  $('meName').textContent = me?.display_name || me?.username || '未登录';
  $('meSub').textContent = me?.bio || (signed ? `@${me?.username || uidShort(state.user.id)}` : '登录后加入聊天');
  const preparing = String(state.activeRoomId || '').startsWith('pending:');
  $('messageInput').disabled = !signed || !state.activeRoomId || preparing;
  $('messageInput').placeholder = preparing ? '会话准备中…' : (state.activeRoomId ? '发消息，@ 可以提醒对方…' : '请先选择会话');
}

function roomLabel(room) {
  if (room.kind === 'lobby') return '大厅';
  if (room.kind === 'dm') return '私聊';
  return '群聊';
}
function roomTitle(room) {
  if (!room) return '未选择会话';
  if (room.kind === 'lobby') return room.name || '公共大厅';
  if (room.kind === 'dm') {
    const peer = (room.members || []).find(m => m !== state.user?.id);
    return state.profiles.get(peer)?.display_name || '私聊会话';
  }
  return room.name || `群聊 ${uidShort(room.id)}`;
}
function roomAvatar(room, cls) {
  if (!room) return `<span class="${cls}">?</span>`;
  if (room.kind === 'dm') {
    const peer = (room.members || []).find(m => m !== state.user?.id);
    return avatarHtml(state.profiles.get(peer) || { id: peer, display_name: '私聊' }, cls);
  }
  if (room.avatar_url) return `<span class="${cls}"><img src="${escapeHtml(room.avatar_url)}" alt=""></span>`;
  return `<span class="${cls}">${escapeHtml(initials(roomTitle(room)))}</span>`;
}

function renderRooms() {
  const box = $('convList');
  const rooms = state.rooms.filter(r => roomTitle(r).toLowerCase().includes(state.roomSearch.toLowerCase()));
  if (!rooms.length) {
    box.innerHTML = `<div class="empty-hint">${state.user ? '没有匹配的会话' : '登录后加载会话'}</div>`;
    return;
  }
  box.innerHTML = rooms.map(r => {
    const last = state.lastMessages.get(r.id);
    const unread = state.unread[r.id] || 0;
    const preview = last
      ? (last.kind === 'text' ? decodeContent(last.content).text
        : last.kind === 'image' ? '[图片]'
        : last.kind === 'redpacket' ? `[红包] ${decodeContent(last.content).text || state.packets.get(last.packet_id)?.blessing || '恭喜发财，大吉大利'}`
        : last.kind === 'system' ? (String(last.content).startsWith('recall:') ? '删除了一条消息' : last.content)
        : '[文件]')
      : '暂无消息';
    return `<div class="conv ${r.id === state.activeRoomId ? 'active' : ''}" data-room="${r.id}">
      ${roomAvatar(r, 'avatar avatar-md')}
      <div class="conv-main">
        <div class="conv-row"><span class="conv-name">${escapeHtml(roomTitle(r))}</span>
          <span class="conv-tag">${roomLabel(r)}</span>
          <span class="conv-time">${last ? formatTime(last.created_at) : ''}</span></div>
        <div class="conv-row"><span class="conv-prev">${escapeHtml(preview)}</span>
          ${unread ? `<span class="conv-badge">${unread > 99 ? '99+' : unread}</span>` : ''}</div>
      </div>
    </div>`;
  }).join('');
}

const QUOTE_MARK = '\u0001';
const QUOTE_SEP = '\u001f';

function encodeQuote(text, quote) {
  if (!quote) return text;
  return `${QUOTE_MARK}${quote.name}${QUOTE_SEP}${quote.text}${QUOTE_MARK}${text}`;
}

function decodeContent(raw) {
  const value = String(raw || '');
  if (!value.startsWith(QUOTE_MARK)) return { text: value, quote: null };
  const end = value.indexOf(QUOTE_MARK, 1);
  if (end < 0) return { text: value, quote: null };
  const parts = value.slice(1, end).split(QUOTE_SEP);
  return {
    quote: { name: parts[0] || '', text: parts.slice(1).join(QUOTE_SEP) },
    text: value.slice(end + 1)
  };
}

function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (!n) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

const FILE_TTL = 24 * 60 * 60 * 1000;   // 文件保留 24 小时
const IMAGE_TTL = 7 * 24 * 60 * 60 * 1000; // 图片保留 7 天

// 文件传输凭证四档（与 sql/file-pass.sql 保持一致）
const FILE_TIERS = [
  {
    id: 'basic', name: '基础版', price: 0, limit: 20 * 1024 * 1024,
    desc: '每天 20.0 MB 文件额度', subtitle: '零成本起步，满足日常小文件传输',
    features: ['单文件最大 20.0 MB', '文件 24 小时自动清理', '不支持动态发送文件']
  },
  {
    id: 'pro', name: '进阶版', price: 60, limit: 100 * 1024 * 1024,
    desc: '每天 100.0 MB 文件额度', subtitle: '高频使用，轻松交付更多文件',
    features: ['单文件最大 100.0 MB', '24 小时自动清理', '不支持动态发送文件']
  },
  {
    id: 'flagship', name: '旗舰版', price: 120, limit: 200 * 1024 * 1024,
    desc: '每天 200.0 MB 文件额度', subtitle: '满足重度需求，从容完成大文件传输',
    features: ['单文件最大 200.0 MB', '24 小时自动清理', '支持发送单文件最大10MB的动态附件1个']
  },
  {
    id: 'supreme', name: '至尊版', price: 360, limit: 300 * 1024 * 1024,
    desc: '每天 300.0 MB 文件额度', subtitle: '顶配豪华，超大文件从容传输',
    features: ['单文件最大 300.0 MB', '文件 24 小时自动清理', '支持发送单文件最大20MB的动态附件2个']
  }
];
// 文件是否已过期：链接被清理，或发送超过 24 小时
function fileExpired(msg) {
  if (!msg.file_url) return true;
  if (!msg.created_at) return false;
  return Date.now() - new Date(msg.created_at).getTime() >= FILE_TTL;
}
// 图片是否已过期：链接被清理，或发送超过 7 天
function imageExpired(msg) {
  if (!msg.file_url) return true;
  if (!msg.created_at) return false;
  return Date.now() - new Date(msg.created_at).getTime() >= IMAGE_TTL;
}
// 文件剩余可读时间文案
function fileRemainText(msg) {
  const left = FILE_TTL - (Date.now() - new Date(msg.created_at).getTime());
  if (left <= 0) return '已清理';
  const hours = Math.floor(left / 3600000);
  if (hours >= 1) return `还剩 ${hours} 小时`;
  const mins = Math.max(1, Math.floor(left / 60000));
  return `还剩 ${mins} 分钟`;
}

// 红包状态：本地缓存由 kce_get_redpackets 拉取，Realtime 事件触发刷新
function redpacketInfo(msg) {
  const packet = state.packets.get(msg.packet_id) || null;
  const claims = packet?.claims || [];
  const myClaim = claims.find(c => c.userId === state.user?.id) || null;
  const expired = !!packet && Date.parse(packet.expiresAt) < Date.now();
  const finished = !!packet && (packet.claimedCount >= packet.count || expired);
  let status = '点击领取红包';
  let cls = '';
  if (myClaim) { status = `已领取 ${myClaim.amount} P币`; cls = 'rp-done'; }
  else if (expired) { status = '红包已过期'; cls = 'rp-expired'; }
  else if (finished) { status = '红包已领完'; cls = 'rp-done'; }
  else if (!packet) { status = '红包加载中…'; }
  return { packet, claims, myClaim, expired, finished, status, cls };
}

function redpacketCardHtml(msg) {
  const info = redpacketInfo(msg);
  const blessing = info.packet?.blessing || decodeContent(msg.content).text || '恭喜发财，大吉大利';
  const status = info.myClaim
    ? `<small class="rp-got">${escapeHtml(info.status)}</small>`
    : `<small>${escapeHtml(info.status)}</small>`;
  return `<div class="redpacket-card ${info.cls}" data-packet="${escapeHtml(msg.packet_id || '')}" data-msg="${escapeHtml(msg.id)}" role="button" tabindex="0" aria-label="查看红包">
    <div class="rp-main">
      <span class="rp-icon"><svg class="ico"><use href="#i-redpacket"></use></svg></span>
      <span class="rp-info"><b>${escapeHtml(blessing)}</b>${status}</span>
      <svg class="ico rp-arrow"><use href="#i-chevron"></use></svg>
    </div>
    <div class="rp-foot">P币红包 · ${info.packet ? `${info.packet.claimedCount}/${info.packet.count} 已领` : '点击查看'}</div>
  </div>`;
}

function messageHtml(msg) {
  const mine = msg.user_id === state.user?.id;
  // 资料缺失时给一个带 id 的占位对象：头像按 id 生成稳定颜色并显示首字，
  // 不再出现通体红色空白头像
  const p = state.profiles.get(msg.user_id) || { id: msg.user_id, display_name: '用户' };
  const name = p?.display_name || p?.username || '用户';
  if (msg.kind === 'system') {
    let text = msg.content;
    if (String(text).startsWith('recall:')) {
      const rest = String(text).slice(7);
      const pipe = rest.indexOf('|');
      const suffix = pipe >= 0 ? rest.slice(pipe + 1) : '删除了一条消息';
      const who = msg.user_id === state.user?.id ? '你' : (p?.display_name || p?.username || '用户');
      text = `${who}${suffix}`;
    }
    return `<div class="system-msg" data-id="${escapeHtml(msg.id)}">${escapeHtml(text)}</div>`;
  }
  const decoded = decodeContent(msg.content);
  const quoteHtml = decoded.quote
    ? `<div class="reply-block"><b>${escapeHtml(decoded.quote.name)}</b><span>${escapeHtml(decoded.quote.text)}</span></div>`
    : '';
  // 图片/文件可以附带文字说明，这部分同样编码在 content 里，必须渲染出来
  const captionHtml = decoded.text
    ? `<div class="media-caption">${highlight(escapeHtml(decoded.text))}</div>`
    : '';
  let body = '';
  let card = false;
  let redpacket = false;
  if (msg.failed && !msg.file_url && (msg.kind === 'file' || msg.kind === 'image')) {
    card = true;
    const safeName = escapeHtml(msg.file_name || '文件');
    body = `<div class="file-card failed"><span class="file-icon"><svg class="ico"><use href="#i-file"></use></svg></span>
      <span class="file-info"><b>${safeName}</b><small>发送失败</small></span></div>`;
    body = quoteHtml + body + captionHtml;
  } else if (msg.kind === 'redpacket') {
    redpacket = true;
    body = redpacketCardHtml(msg);
  } else if (msg.uploading && (msg.kind === 'file' || msg.kind === 'image')) {
    // 上传中：消息立即上屏，但只存在于本地，不写库，所以别人看不到
    card = true;
    const total = msg.file_size || 0;
    const loaded = msg.uploaded || 0;
    const pct = total ? Math.min(100, Math.round(loaded / total * 100)) : 0;
    if (msg.kind === 'image' && msg.localPreview) {
      // 图片先显示本地预览，不用等上传完成
      body = `<div class="upload-image-wrap" data-upload-id="${escapeHtml(msg.id)}">
        <img src="${escapeHtml(msg.localPreview)}" alt="图片上传中">
        <span class="upload-image-mask">
          <span class="upload-bar"><i style="width:${pct}%"></i></span>
          <small class="upload-pct">${pct}%</small>
        </span>
        <button class="file-cancel" data-cancel-upload="${escapeHtml(msg.id)}" title="取消上传" aria-label="取消上传">×</button>
      </div>`;
    } else {
      const safeName = escapeHtml(msg.file_name || '上传中');
      body = `<div class="file-card uploading" data-upload-id="${escapeHtml(msg.id)}">
        <span class="file-icon"><svg class="ico"><use href="#i-file"></use></svg></span>
        <span class="file-info"><b>${safeName}</b>
          <small class="upload-meta">${formatBytes(loaded)} / ${formatBytes(total)} · ${pct}%</small>
          <span class="upload-bar"><i style="width:${pct}%"></i></span></span>
        <button class="file-cancel" data-cancel-upload="${escapeHtml(msg.id)}" title="取消上传" aria-label="取消上传">×</button>
      </div>`;
    }
    body = quoteHtml + body + captionHtml;
  } else if (msg.kind === 'image') {
    if (imageExpired(msg)) {
      body = `<div class="media-expired"><svg class="ico"><use href="#i-image"></use></svg><span>图片已清理</span></div>`;
    } else {
      body = `<img src="${escapeHtml(msg.file_url)}" alt="图片" loading="lazy">`;
    }
    body = quoteHtml + body + captionHtml;
  } else if (msg.kind === 'file') {
    card = true;
    const safeName = escapeHtml(msg.file_name || '下载文件');
    const expired = fileExpired(msg);
    body = `<div class="file-card ${expired ? 'expired' : ''}">
      <span class="file-icon"><svg class="ico"><use href="#i-file"></use></svg></span>
      <span class="file-info"><b>${safeName}</b>
        <small>${escapeHtml(formatBytes(msg.file_size))} · ${expired ? '文件已清理' : escapeHtml(fileRemainText(msg))}</small></span>
      ${expired ? '' : `<button class="file-download" data-url="${escapeHtml(msg.file_url)}" data-name="${safeName}"
              title="下载文件到本地" aria-label="下载文件">
        <svg class="ico"><use href="#i-download"></use></svg></button>`}
    </div>`;
    body = quoteHtml + body + captionHtml;
  } else {
    body = quoteHtml + highlight(renderMentionHtml(escapeHtml(decoded.text), msg));
  }
  // 商店装扮：按发送者装备的头像框/气泡加样式类（default 不加，保持原生外观）
  const frame = p?.equip_frame && p.equip_frame !== 'default' ? p.equip_frame : '';
  const bubbleSkin = p?.equip_bubble && p.equip_bubble !== 'default' ? p.equip_bubble : '';
  const avatarPart = frame
    ? `<span class="avatar-framed af-${frame}">${avatarHtml(p, 'avatar avatar-sm')}</span>`
    : avatarHtml(p, 'avatar avatar-sm');
  // 群角色与群头衔都显示在昵称前：群主 / 管理员 / 自定义头衔
  const msgRoom = state.rooms.find(r => r.id === msg.room_id);
  const msgRole = roomRole(msgRoom, msg.user_id);
  const roleBadge = msgRole === 'owner'
    ? '<span class="msg-role owner">群主</span>'
    : msgRole === 'admin' ? '<span class="msg-role admin">管理员</span>' : '';
  const msgTitle = msgRoom?.member_titles?.[msg.user_id] || '';
  const titleBadge = msgTitle ? `<span class="msg-role title">${escapeHtml(msgTitle)}</span>` : '';
  const botBadge = isBotProfile(p)
    ? '<span class="msg-role bot"><svg class="ico"><use href="#i-bot"></use></svg>机器人</span>' : '';
  return `<div class="chat-msg ${mine ? 'mine' : ''} ${card ? 'has-file' : ''} ${redpacket ? 'has-redpacket' : ''} ${state.quote?.id === msg.id ? 'quoted' : ''}" data-id="${msg.id}">
    ${avatarPart}
    <div class="msg-wrap">
      <div class="msg-meta">${roleBadge}${botBadge}${titleBadge}<b>${escapeHtml(name)}</b></div>
      <div class="bubble ${bubbleSkin ? 'bubble-sk-' + bubbleSkin : ''}">${body}</div>
    </div>
    <span class="msg-time">${formatTime(msg.created_at)}</span>
  </div>`;
}

function renderMentionHtml(escapedText, msg) {
  let out = escapedText;
  (msg?.mentions || []).forEach(id => {
    const p = state.profiles.get(id);
    const name = p?.display_name || p?.username;
    if (!name) return;
    const esc = escapeHtml(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`@${esc}`, 'g'), `<span class="mention">@${escapeHtml(name)}</span>`);
  });
  return out;
}

function highlight(text) {
  const q = state.msgSearch.trim();
  if (!q) return text;
  const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text.replace(new RegExp(escaped, 'gi'), (m) => `<mark class="search-hit">${m}</mark>`);
}

function renderMessages(keepScroll = false, silent = false) {
  const box = $('messages');
  const previousTop = box.scrollTop;
  // 全量重绘不播放入场动画，动画只由 appendMessage 给新到的那一条加 msg-enter
  box.classList.toggle('no-anim', silent);
  sortMessages(state.messages); // 兜底：修复乱序到达或历史数据造成的错位
  if (!state.messages.length) {
    const loadError = state.messageLoadError.get(state.activeRoomId);
    if (loadError) {
      box.innerHTML = `<div class="chat-empty chat-load-error">
        <span>消息加载失败：${escapeHtml(loadError)}</span>
        <button class="retry-load" id="retryLoadBtn" type="button">重新加载</button>
      </div>`;
      return;
    }
    if (state.messageLoading === state.activeRoomId && state.user) {
      box.innerHTML = `<div class="chat-loading"><span class="chat-spinner"></span>加载消息中…</div>`;
      return;
    }
    box.innerHTML = `<div class="chat-empty">${state.user ? '还没有消息，发一句打个招呼吧' : '登录后会在这里看到实时消息'}</div>`;
    return;
  }
  const frag = document.createDocumentFragment();
  let lastDay = null;
  const seenIds = new Set();
  state.messages.forEach(m => {
    if (seenIds.has(m.id)) return; // 防御重复投递 / 历史脏数据
    seenIds.add(m.id);
    const d = new Date(m.created_at).toDateString();
    if (d !== lastDay) { frag.appendChild(el('div', 'date-divider', dayLabel(m.created_at))); lastDay = d; }
    const wrap = el('div');
    wrap.innerHTML = messageHtml(m);
    frag.appendChild(wrap.firstChild);
  });
  box.innerHTML = '';
  box.appendChild(frag);
  if (keepScroll) box.scrollTop = previousTop;
  else scrollBottom();
  updateSearchCount();
  updateDownloadButtons();
}

function renderQuote() {
  const box = $('quotePreview');
  if (!box) return;
  box.classList.toggle('hide', !state.quote);
  if (state.quote) {
    $('quoteName').textContent = `回复 ${state.quote.name}`;
    $('quoteText').textContent = state.quote.text;
  }
}

function markQuoted(id) {
  document.querySelectorAll('.chat-msg.quoted').forEach(node => node.classList.remove('quoted'));
  if (!id) return;
  const node = [...document.querySelectorAll('.chat-msg')].find(n => n.dataset.id === id);
  if (node) node.classList.add('quoted');
}

function setQuote(msg) {
  if (!msg) return;
  const p = state.profiles.get(msg.user_id);
  const name = p?.display_name || p?.username || '用户';
  const text = msg.kind === 'file'
    ? `[文件] ${msg.file_name || ''}`
    : msg.kind === 'redpacket'
      ? `[红包] ${decodeContent(msg.content).text.slice(0, 60)}`
      : decodeContent(msg.content).text.slice(0, 120);
  state.quote = { id: msg.id, name, text };
  renderQuote();
  markQuoted(msg.id);
  $('messageInput').focus();
}

function clearQuote() {
  if (!state.quote) return;
  state.quote = null;
  renderQuote();
  markQuoted(null);
}

function appendMessage(msg) {
  const box = $('messages');
  state.messageLoading = null;
  box.querySelector('.chat-empty')?.remove();
  box.querySelector('.chat-loading')?.remove();
  // Realtime 可能乱序到达；不在末尾就整表静默重绘（保留滚动位置），不重播动画
  if (state.messages[state.messages.length - 1]?.id !== msg.id) {
    renderMessages(true, true);
    return;
  }
  const d = new Date(msg.created_at).toDateString();
  const last = state.messages[state.messages.length - 2];
  if (!last || new Date(last.created_at).toDateString() !== d) {
    box.appendChild(el('div', 'date-divider', dayLabel(msg.created_at)));
  }
  const wrap = el('div');
  wrap.innerHTML = messageHtml(msg);
  const node = wrap.firstChild;
  // 入场动画只给这一条新消息；此前移除容器 no-anim 会让整屏旧消息一起重播动画
  if (node) node.classList.add('msg-enter');
  box.appendChild(node);
  updateSearchCount();
  updateDownloadButtons();
}

function scrollBottom() {
  const box = $('messages');
  const doScroll = () => { box.scrollTop = box.scrollHeight; };
  doScroll(); // 先立即滚一次，避免首帧看到中间位置
  // 双 rAF：等布局/字体稳定后再滚，解决切会话偶尔停在中间的问题
  requestAnimationFrame(() => {
    doScroll();
    requestAnimationFrame(doScroll);
  });
}

// 大厅没有固定成员表，用在线 Presence 作为成员列表
function roomMemberIds(room) {
  if (!room) return [];
  const ids = new Set(room.members || []);
  if (room.kind === 'lobby') {
    // 大厅默认展示所有真人资料；机器人只展示仍在机器人列表里的，避免已删除机器人的资料残留
    state.profiles.forEach((p, id) => { if (!isBotProfile(p)) ids.add(id); });
    (state.bots || []).forEach(b => { if (b.active !== false) ids.add(b.id); });
    if (state.user?.id) ids.add(state.user.id);
  }
  return [...ids];
}

function renderRoomHeader() {
  const room = state.rooms.find(r => r.id === state.activeRoomId);
  $('roomAvatar').outerHTML = roomAvatar(room, 'avatar avatar-sm').replace('class="', 'id="roomAvatar" class="');
  $('roomTitle').textContent = roomTitle(room);
  const count = roomMemberIds(room).length;
  $('roomMeta').textContent = room ? `${roomLabel(room)} · ${count || (room.kind === 'lobby' ? '公开' : 0)} 位成员` : '选择会话开始聊天';
}

function isRoomOwner(room) {
  return !!(room && room.kind !== 'dm' && state.user && room.created_by === state.user.id);
}

// 机器人资料：创建时统一写入 bio='机器人'、用户名 bot_ 前缀
function isBotProfile(p) {
  if (!p) return false;
  return p.bio === '机器人' || /^bot_/.test(String(p.username || ''));
}

// 群角色：owner（群主）/ admin（管理员）/ member（普通成员）/ none
function roomRole(room, uid) {
  if (!room || !uid || room.kind === 'dm') return 'none';
  if (room.created_by === uid) return 'owner';
  if ((room.admins || []).includes(uid)) return 'admin';
  // 公共大厅没有固定成员表，所有登录用户都视为成员，群主才能正常管理
  if (room.kind === 'lobby') return 'member';
  if ((room.members || []).includes(uid)) return 'member';
  return 'none';
}

// 踢人权限：只有群主/管理员可踢；不可踢自己、群主；
// 管理员不可踢同级管理员，群主可以踢管理员。
function canKickMember(room, targetId) {
  const me = roomRole(room, state.user?.id);
  if (me !== 'owner' && me !== 'admin') return false;
  if (!targetId || targetId === state.user?.id) return false;
  const target = roomRole(room, targetId);
  if (target === 'none' || target === 'owner') return false;
  if (me === 'admin' && target === 'admin') return false;
  return true;
}

// 群聊上方的公告提示条：显示群主设置的最新群公告，支持展开全文与收起
function renderRoomNotice() {
  const box = $('roomNotice');
  if (!box) return;
  const room = state.rooms.find(r => r.id === state.activeRoomId);
  // 私聊、无会话、被手动收起时不显示
  if (!room || room.kind === 'dm' || state.noticeDismissed.has(room.id)) {
    box.classList.add('hide');
    return;
  }
  const notice = state.notices.find(n => n.room_id === room.id && n.title === '群公告');
  if (!notice || !notice.content) {
    box.classList.add('hide');
    return;
  }
  box.classList.remove('hide');
  box.classList.remove('expanded');
  $('roomNoticeExpand').textContent = '查看全文';
  $('roomNoticeExpand').classList.remove('hide');
  const author = state.profiles.get(notice.created_by);
  const avatar = $('roomNoticeAvatar');
  if (notice.created_by && state.profiles.has(notice.created_by)) {
    avatar.outerHTML = avatarHtml(author, 'room-notice-avatar').replace('class="', 'id="roomNoticeAvatar" class="');
  } else {
    avatar.textContent = (room.kind === 'lobby' ? '公' : initials(roomTitle(room))) || '公';
  }
  $('roomNoticeAuthor').textContent = author?.display_name || author?.username || '群主';
  $('roomNoticeTime').textContent = notice.created_at ? `设置 · ${formatTime(notice.created_at)}` : '';
  const textEl = $('roomNoticeText');
  textEl.textContent = notice.content;
  // 内容未超过两行（未被截断）时隐藏「查看全文」按钮
  requestAnimationFrame(() => {
    const btn = $('roomNoticeExpand');
    if (!btn || box.classList.contains('hide')) return;
    const truncated = textEl.scrollHeight > textEl.clientHeight + 1;
    btn.classList.toggle('hide', !truncated);
    if (!truncated) box.classList.remove('expanded');
  });
}

function renderAside() {
  const room = state.rooms.find(r => r.id === state.activeRoomId);
  $('asideRoomAvatar').outerHTML = roomAvatar(room, 'avatar avatar-lg').replace('class="', 'id="asideRoomAvatar" class="');
  $('asideRoomName').textContent = roomTitle(room);
  $('asideRoomDesc').textContent = room ? `${roomLabel(room)} · 实时同步` : '未选择会话';
  const related = state.notices.filter(n => !n.room_id || n.room_id === state.activeRoomId);
  $('asideNoticeCount').textContent = related.length;
  $('asideNotice').textContent = related.length ? related.slice(0, 2).map(n => n.content).join('\n\n') : '暂无公告';
  $('asideNoticeBlock').classList.toggle('hide', room?.kind === 'dm');
  const owner = isRoomOwner(room);
  $('editRoomBtn').classList.toggle('hide', !owner);
  $('editNoticeBtn').classList.toggle('hide', !owner || room?.kind === 'dm');
  // 所有群成员都可打开成员管理：普通成员只能拉人，群主/管理员还能踢人，群主还能设管理员
  $('manageMembersBtn').classList.toggle('hide', room?.kind !== 'group' || roomRole(room, state.user?.id) === 'none');
  // 解散按钮：仅群主可见；退出按钮：群聊普通成员/管理员可见，群主不显示
  $('dissolveZone').classList.toggle('hide', !owner || room?.kind !== 'group');
  const canLeave = room?.kind === 'group' && roomRole(room, state.user?.id) !== 'none' && !owner;
  $('leaveZone').classList.toggle('hide', !canLeave);
  renderMembers();
}

function renderMembers() {
  const room = state.rooms.find(r => r.id === state.activeRoomId);
  // 切换会话自动收起搜索，避免把上个群的关键词带过来
  if (state.memberSearchRoom !== state.activeRoomId) {
    state.memberSearchRoom = state.activeRoomId;
    state.memberSearch = '';
    const input = $('memberSearchInput');
    if (input) input.value = '';
    const bar = $('memberSearchBar');
    if (bar) bar.classList.add('hide');
    $('memberLabel')?.classList.remove('searching');
  }
  if (state.botSearchRoom !== state.activeRoomId) {
    state.botSearchRoom = state.activeRoomId;
    state.botSearch = '';
    const input = $('botSearchInput');
    if (input) input.value = '';
    const bar = $('botSearchBar');
    if (bar) bar.classList.add('hide');
    $('botLabel')?.classList.remove('searching');
  }

  const all = roomMemberIds(room);
  const titleOf = (id) => {
    const t = room?.member_titles?.[id];
    return typeof t === 'string' ? t : '';
  };
  const profileOf = (id) => state.profiles.get(id) || { id, display_name: uidShort(id) };
  const match = (id, kw) => {
    const p = profileOf(id);
    return [p.display_name, p.username, p.nickname, uidShort(id), id, titleOf(id)]
      .some(v => String(v || '').toLowerCase().includes(kw));
  };

  const allBots = all.filter(id => isBotProfile(profileOf(id)));
  const humans = all.filter(id => !isBotProfile(profileOf(id)));
  $('asideMemberCount').textContent = humans.length || (room?.kind === 'lobby' ? '公开' : 0);
  $('asideBotCount').textContent = allBots.length;
  $('botBlock').classList.toggle('hide', !allBots.length);

  const kw = (state.memberSearch || '').trim().toLowerCase();
  const botKw = (state.botSearch || '').trim().toLowerCase();
  const shownHumans = kw ? humans.filter(id => match(id, kw)) : humans;
  const shownBots = botKw ? allBots.filter(id => match(id, botKw)) : allBots;

  $('memberList').innerHTML = shownHumans.length ? shownHumans.map(id => {
    const p = profileOf(id);
    const online = state.presence.has(id);
    const role = roomRole(room, id);
    const roleLabel = role === 'owner' ? '群主' : role === 'admin' ? '管理员' : '';
    const title = titleOf(id);
    return `<div class="member" data-member-id="${escapeHtml(id)}">${avatarHtml(p, 'avatar')}
      <span class="member-name">${escapeHtml(p?.display_name || uidShort(id))}</span>
      ${title ? `<span class="member-title" title="${escapeHtml(title)}">${escapeHtml(title)}</span>` : ''}
      ${roleLabel ? `<span class="member-role ${role === 'owner' ? 'owner' : role === 'admin' ? 'admin' : ''}">${roleLabel}</span>` : ''}
      <span class="online-dot ${online ? '' : 'off'}" title="${online ? '在线' : '离线'}"></span>
    </div>`;
  }).join('') : `<div class="empty-hint">${kw ? '没有匹配的成员' : '暂无成员列表'}</div>`;

  $('asideBotList').innerHTML = shownBots.length ? shownBots.map(id => {
    const p = profileOf(id);
    const online = isBotOnline(p);
    return `<div class="member" data-member-id="${escapeHtml(id)}">${avatarHtml(p, 'avatar')}
      <span class="member-name">${escapeHtml(p?.display_name || uidShort(id))}</span>
      <span class="member-role bot"><svg class="ico"><use href="#i-bot"></use></svg>机器人</span>
      <span class="online-dot ${online ? '' : 'off'}" title="${online ? '在线' : '离线'}"></span>
    </div>`;
  }).join('') : `<div class="empty-hint">${botKw ? '没有匹配的机器人' : '暂无机器人'}</div>`;
}

function isFriend(peerId) {
  const uid = state.user?.id;
  if (!uid || !peerId) return false;
  return state.friends.some(f =>
    (f.user_id === uid && f.friend_id === peerId) ||
    (f.friend_id === uid && f.user_id === peerId));
}

async function sendFriendRequestTo(toId, btn = null) {
  if (!state.user) { openAuth(); return; }
  if (!toId || toId === state.user.id) return;
  if (isFriend(toId)) { toast('已经是好友了', 'err'); return; }
  if (state.requests.some(r =>
    r.from_user === state.user.id && r.to_user === toId && r.status === 'pending')) {
    toast('好友申请已发送，请等待对方处理', 'err'); return;
  }
  const tmpId = `tmp:${Date.now()}:${toId}`;
  state.requests.unshift({
    id: tmpId, from_user: state.user.id, to_user: toId,
    status: 'pending', created_at: new Date().toISOString(), optimistic: true
  });
  if (btn) { btn.disabled = true; btn.textContent = '已发送'; }
  closeMask('modalMask');
  renderRequests();
  toast('好友申请已发送', 'ok');
  try {
    await api.sendFriendRequest(state.user.id, toId);
  } catch (err) {
    state.requests = state.requests.filter(r => r.id !== tmpId);
    if (btn) { btn.disabled = false; btn.textContent = '加好友'; }
    renderRequests();
    toast('发送失败：' + err.message, 'err');
  }
}

function renderFriends() {
  const uid = state.user?.id;
  const peers = state.friends.map(f => f.user_id === uid ? f.friend_id : f.user_id);
  $('friendCount').textContent = peers.length;
  $('friendList').innerHTML = peers.length ? peers.map(id => {
    const p = state.profiles.get(id);
    const online = state.presence.has(id);
    return `<div class="friend-row" data-user-id="${escapeHtml(id)}">${avatarHtml(p, 'avatar avatar-md')}
      <span class="info"><b>${escapeHtml(p?.display_name || uidShort(id))}</b>
      <small>${online ? '在线' : '离线'} · @${escapeHtml(p?.username || uidShort(id))}</small></span>
      <button class="small-btn" data-chat-peer="${id}">私聊</button>
      <button class="small-btn danger" data-remove-friend="${id}">删除</button>
    </div>`;
  }).join('') : '<div class="empty-hint">还没有好友，点右上角添加</div>';
}

function renderRequests() {
  const uid = state.user?.id;
  const list = state.requests.filter((r, i, arr) =>
    r.status === 'pending' && arr.findIndex(x => x.id === r.id) === i);
  $('requestCount').textContent = list.length;
  $('requestList').innerHTML = list.length ? list.map(r => {
    const incoming = r.to_user === uid;
    const other = incoming ? r.from_user : r.to_user;
    const p = state.profiles.get(other);
    return `<div class="friend-row" data-user-id="${escapeHtml(other)}">${avatarHtml(p, 'avatar avatar-md')}
      <span class="info"><b>${escapeHtml(p?.display_name || uidShort(other))}</b>
      <small>${incoming ? '请求添加你为好友' : '等待对方处理'} · ${formatTime(r.created_at)}</small></span>
      ${incoming
        ? `<button class="small-btn ok" data-accept="${r.id}" data-from="${r.from_user}" data-to="${r.to_user}">接受</button>
           <button class="small-btn" data-reject="${r.id}">忽略</button>`
        : `<button class="small-btn" data-reject="${r.id}">撤回</button>`}
    </div>`;
  }).join('') : '<div class="empty-hint">暂无申请</div>';
  updateBadges();
}

function renderNotices() {
  $('noticeList').innerHTML = state.notices.length ? state.notices.map(n => `<div>
    <h4>${escapeHtml(n.title)}</h4><p>${escapeHtml(n.content)}</p>
    <small>${n.room_id ? '会话公告' : '全局公告'} · ${formatTime(n.created_at)}</small>
  </div>`).join('') : '<div class="empty-hint">暂无公告</div>';
}

function applyProfileBackground() {
  const bg = localStorage.getItem('kce_profile_bg');
  $('settingsContent').style.backgroundImage = bg ? `linear-gradient(rgba(127,127,127,.08), rgba(127,127,127,.08)), url("${bg}")` : '';
  $('removeBgBtn').classList.toggle('hide', !(bg || state.profile?.home_cover_url));
}

function renderSettings() {
  if (!state.user || !state.profile) return;
  $('settingsNavName').textContent = state.profile.display_name || state.profile.username || '未登录';
  $('settingsNavSince').textContent = `加入于 ${new Date(state.profile.created_at || Date.now()).toLocaleDateString('zh-CN')}`;
  const shown = state.pendingAvatarUrl
    ? { ...state.profile, avatar_url: state.pendingAvatarUrl }
    : state.profile;
  $('settingsAvatar').outerHTML = avatarHtml(shown, 'avatar avatar-xl').replace('class="', 'id="settingsAvatar" class="');
  $('settingsNavAvatar').outerHTML = avatarHtml(state.profile, 'avatar avatar-md').replace('class="', 'id="settingsNavAvatar" class="');
  applyProfileBackground();
  $('settingName').value = state.profile.display_name || '';
  $('settingBio').value = state.profile.bio || '';
  const soundToggle = $('messageSoundToggle');
  if (soundToggle) soundToggle.checked = messageSoundEnabled();
  renderHomeSettings();
  $('currentPassword').value = '';
  $('newPassword').value = '';
}

/* ========================= 个人名片 / 个人主页 ========================= */
function profileById(id) {
  if (!id) return null;
  return id === state.user?.id ? (state.profile || state.profiles.get(id)) : state.profiles.get(id);
}
async function ensureProfile(id) {
  const local = profileById(id);
  if (local) return local;
  try {
    const list = await api.fetchProfiles([id]);
    list.forEach(p => state.profiles.set(p.id, p));
  } catch (_) { /* 拉取失败时用占位资料展示 */ }
  return profileById(id) || { id, display_name: uidShort(id) };
}
function profileAvatarHtml(p, cls = 'avatar') {
  const frame = p?.equip_frame && p.equip_frame !== 'default' ? p.equip_frame : '';
  return frame
    ? `<span class="avatar-framed af-${frame}">${avatarHtml(p, cls)}</span>`
    : avatarHtml(p, cls);
}
function isBotOnline(p) {
  if (!isBotProfile(p)) return false;
  const seen = Date.parse(p?.last_seen || '');
  return Number.isFinite(seen) && Date.now() - seen < 15000;
}
function presenceLabel(p, id) {
  if (isBotOnline(p)) return { text: '在线', cls: '' };
  if (!state.presence.has(id)) return { text: '离线', cls: 'off' };
  const s = p?.presence_status || 'online';
  if (s === 'busy') return { text: p?.presence_text || '忙碌', cls: 'busy' };
  if (s === 'custom') return { text: p?.presence_text || '在线', cls: '' };
  return { text: '在线', cls: '' };
}
function profileStats(id) {
  const p = profileById(id);
  const created = Date.parse(p?.created_at || '');
  const days = Number.isFinite(created) ? Math.max(1, Math.floor((Date.now() - created) / 86400000) + 1) : 1;
  const friends = state.friends.filter(f => f.user_id === id || f.friend_id === id).length;
  const groups = state.rooms.filter(r => r.kind === 'group' && (r.members || []).includes(id)).length;
  return { days, friends, groups };
}
function profileInterests(p) {
  return Array.isArray(p?.home_interests) ? p.home_interests.filter(x => typeof x === 'string' && x.trim()).slice(0, 8) : [];
}
function formatBirthday(value) {
  const m = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return value || '';
  return `${Number(m[2])}月${Number(m[3])}日`;
}
function profileCoverClass(key) {
  return `cover-${['aurora', 'sakura', 'ocean', 'sunset', 'forest', 'night'].includes(key) ? key : 'aurora'}`;
}
function profileTagsHtml(tags) {
  return tags.length ? `<div class="profile-tags">${tags.map(t => `<span class="profile-tag">${escapeHtml(t)}</span>`).join('')}</div>` : '';
}

function profileIdText(id) {
  if (isBotProfile(profileById(id))) {
    const botRank = state.botOrder?.get(id);
    return botRank ? `BOT ${botRank} · ${uidShort(id)}` : `BOT · ${uidShort(id)}`;
  }
  const rank = state.userOrder?.get(id);
  return rank ? `ID ${rank} · ${uidShort(id)}` : `ID ${uidShort(id)}`;
}
function renderProfileCard(id) {
  const p = profileById(id) || { id, display_name: uidShort(id) };
  const self = id === state.user?.id;
  const presence = presenceLabel(p, id);
  const stats = profileStats(id);
  const tags = profileInterests(p);
  const bot = isBotProfile(p);
  const bio = bot ? '' : (p.home_tagline || p.bio || '');
  const sent = state.requests.some(r =>
    r.from_user === state.user?.id && r.to_user === id && r.status === 'pending');
  const rows = [
    p.home_location ? `<div class="profile-info-row"><b>所在地</b><span>${escapeHtml(p.home_location)}</span></div>` : '',
    p.home_birthday ? `<div class="profile-info-row"><b>生日</b><span>${escapeHtml(formatBirthday(p.home_birthday))}</span></div>` : ''
  ].join('');
  $('profileCard').innerHTML = `
    <button class="icon-btn profile-card-close" data-profile-close aria-label="关闭"><svg class="ico"><use href="#i-close"></use></svg></button>
    <div class="profile-card-head">
      ${profileAvatarHtml(p)}
      <div>
        <div class="profile-card-name">${escapeHtml(p.display_name || p.username || uidShort(id))}</div>
        <div class="profile-card-sub">@${escapeHtml(p.username || uidShort(id))} · ${escapeHtml(profileIdText(id))}</div>
        <span class="profile-presence ${presence.cls}"><i></i>${escapeHtml(presence.text)}</span>
      </div>
    </div>
    ${bot ? '' : `<div class="profile-card-stats">
      <div><b>${stats.days}</b><small>注册天数</small></div>
      <div><b>${stats.friends}</b><small>好友</small></div>
      <div><b>${stats.groups}</b><small>群聊</small></div>
    </div>`}
    ${bio ? `<div class="profile-card-bio">${escapeHtml(bio)}</div>` : ''}
    ${bot ? '' : rows}
    ${bot ? '' : profileTagsHtml(tags)}
    ${bot ? '' : `<div class="profile-card-foot">
      <button class="soft-btn" data-profile-page="${escapeHtml(id)}">个人主页</button>
      ${self
        ? `<button class="primary-btn" data-profile-edit>编辑资料</button>`
        : isFriend(id)
          ? `<button class="primary-btn" data-profile-dm="${escapeHtml(id)}">发消息</button>`
          : `<button class="primary-btn" data-profile-add="${escapeHtml(id)}" ${sent ? 'disabled' : ''}>${sent ? '已发送' : '加好友'}</button>`}
    </div>`}`;
  profileCardId = id;
  $('profileCardMask').classList.remove('hide');
}
async function openProfileCard(id) {
  if (!id) return;
  await ensureProfile(id);
  renderProfileCard(id);
}
function closeProfileCard() {
  $('profileCardMask').classList.add('hide');
  profileCardId = null;
}

function renderProfilePage(id) {
  const p = profileById(id) || { id, display_name: uidShort(id) };
  const self = id === state.user?.id;
  const presence = presenceLabel(p, id);
  const stats = profileStats(id);
  const tags = profileInterests(p);
  const title = p.home_title || (self ? '我的空间' : `${p.display_name || 'Ta'}的空间`);
  const tagline = p.home_tagline || p.bio || '这个人很神秘，还没有填写介绍。';
  const status = p.home_status || presence.text;
  $('profilePageBody').innerHTML = `
    <div class="profile-cover ${profileCoverClass(p.home_cover)}${p.home_cover_url ? ' profile-cover-image' : ''}"${p.home_cover_url ? ` style="--cover-url:url('${escapeHtml(p.home_cover_url)}')"` : ''}></div>
    <div class="profile-page-head">
      ${profileAvatarHtml(p)}
      <div style="padding-bottom:8px">
        <div class="profile-page-name">${escapeHtml(p.display_name || p.username || uidShort(id))}</div>
        <div class="profile-page-meta">@${escapeHtml(p.username || uidShort(id))} · ${escapeHtml(profileIdText(id))} · ${escapeHtml(presence.text)}</div>
      </div>
    </div>
    <div class="profile-page-grid">
      <div>
        <div class="profile-page-card">
          <h3>${escapeHtml(title)}</h3>
          <div class="profile-card-bio">${escapeHtml(tagline)}</div>
          <div class="profile-info-row"><b>状态</b><span>${escapeHtml(status)}</span></div>
          ${p.home_location ? `<div class="profile-info-row"><b>所在地</b><span>${escapeHtml(p.home_location)}</span></div>` : ''}
          ${p.home_birthday ? `<div class="profile-info-row"><b>生日</b><span>${escapeHtml(formatBirthday(p.home_birthday))}</span></div>` : ''}
          ${profileTagsHtml(tags)}
        </div>
        <div class="profile-page-card" style="margin-top:16px">
          <h3>资料</h3>
          <div class="profile-info-row"><b>注册</b><span>${stats.days} 天</span></div>
          <div class="profile-info-row"><b>好友</b><span>${stats.friends} 位</span></div>
          <div class="profile-info-row"><b>群聊</b><span>${stats.groups} 个</span></div>
        </div>
      </div>
      <div class="profile-page-card">
        <h3>${self ? '我的动态' : 'Ta 的动态'}</h3>
        <div class="profile-post-list" id="profilePostList"><div class="profile-empty">正在加载动态…</div></div>
      </div>
    </div>`;
  profilePageId = id;
  void loadProfilePosts(id);
  const sent = state.requests.some(r =>
    r.from_user === state.user?.id && r.to_user === id && r.status === 'pending');
  $('profilePageActions').innerHTML = self
    ? '<button class="soft-btn" id="profilePageEdit">编辑主页</button>'
    : isFriend(id)
      ? '<button class="primary-btn" id="profilePageDm">发消息</button>'
      : `<button class="primary-btn" id="profilePageAdd" ${sent ? 'disabled' : ''}>${sent ? '已发送' : '加好友'}</button>`;
  $('profilePage').classList.remove('hide');
  $('profilePage').scrollTop = 0;
}
async function loadProfilePosts(userId) {
  profilePosts = [];
  try {
    const posts = await api.listUserPosts(userId, 20, state.user?.id || null);
    if (profilePageId !== userId) return;
    profilePosts = posts;
    const box = $('profilePostList');
    if (!box) return;
    box.innerHTML = posts.length
      ? posts.map(p => feedPostHtml(p, { showActions: false, showSocial: true })).join('')
      : '<div class="profile-empty">暂无公开动态</div>';
  } catch (err) {
    if (profilePageId !== userId) return;
    const box = $('profilePostList');
    if (box) box.innerHTML = `<div class="profile-empty">动态加载失败：${escapeHtml(err.message)}</div>`;
  }
}
async function openProfilePage(id) {
  if (!id) return;
  await ensureProfile(id);
  if (isBotProfile(profileById(id))) { toast('机器人没有个人主页'); return; }
  renderProfilePage(id);
}
function closeProfilePage() {
  $('profilePage').classList.add('hide');
  profilePageId = null;
}

function renderHomeSettings() {
  const p = state.profile || {};
  if (!$('homeTitle')) return;
  $('homeTitle').value = p.home_title || '';
  $('homeStatus').value = p.home_status || '';
  $('homeTagline').value = p.home_tagline || '';
  $('homeLocation').value = p.home_location || '';
  $('homeBirthday').value = /^\d{4}-\d{2}-\d{2}$/.test(p.home_birthday || '') ? p.home_birthday : '';
  $('homeInterests').value = profileInterests(p).join(', ');
  const thumb = $('homeCoverThumb');
  thumb.classList.toggle('hide', !p.home_cover_url);
  if (p.home_cover_url) thumb.style.backgroundImage = `url("${escapeHtml(p.home_cover_url)}")`;
  homeCoverDraft = p.home_cover || 'aurora';
  $('homeCoverPicker').querySelectorAll('[data-cover]').forEach(b =>
    b.classList.toggle('active', b.dataset.cover === homeCoverDraft));
  presenceDraft = ['online', 'busy', 'custom'].includes(p.presence_status) ? p.presence_status : 'online';
  $('presenceText').value = p.presence_text || '';
  renderPresenceDraft();
}
function renderPresenceDraft() {
  if (!$('presenceOptions')) return;
  $('presenceOptions').querySelectorAll('[data-presence]').forEach(b =>
    b.classList.toggle('active', b.dataset.presence === presenceDraft));
  const custom = presenceDraft === 'custom' ? (($('presenceText').value || '').trim() || '自定义') : '';
  const text = presenceDraft === 'busy' ? '忙碌' : presenceDraft === 'custom' ? custom : '在线';
  $('presenceHint').textContent = `当前：${text}。修改后立即生效。`;
}

function updateOnline() {
  $('titleOnline').textContent = '在线';
  $('titleDot').classList.toggle('off', state.presence.size === 0);
  const oc = $('titleOnlineCount');
  if (oc) { oc.textContent = state.presence.size > 99 ? '99+' : state.presence.size; oc.classList.toggle('hide', state.presence.size === 0); }
}
function updateBadges() {
  const unreadRooms = unreadTotal();
  const badge = $('railChatBadge');
  badge.textContent = unreadRooms > 99 ? '99+' : unreadRooms;
  badge.classList.toggle('hide', !unreadRooms);
  const reqs = incomingRequestCount();
  const fb = $('railFriendBadge');
  fb.textContent = reqs > 99 ? '99+' : reqs;
  fb.classList.toggle('hide', !reqs);
  // 标题栏红色徽章：未读消息 + 好友申请
  const tb = $('titleUnread');
  if (tb) {
    const total = unreadRooms + reqs;
    tb.textContent = total > 99 ? '99+' : total;
    tb.classList.toggle('hide', !total);
  }
}

/* ========================= 上传进度（只在消息卡片内显示） ========================= */
function removeLocalUploadMessage(row, previousLast) {
  if (!row) return;
  const remove = (arr) => {
    if (!Array.isArray(arr)) return;
    const i = arr.findIndex(m => m.id === row.id);
    if (i >= 0) arr.splice(i, 1);
  };
  remove(state.messages);
  const cached = state.messageCache.get(row.room_id);
  remove(cached);
  // 会话预览回退到上一条真实消息，不能因为取消上传就显示「暂无消息」
  if (state.lastMessages.get(row.room_id)?.id === row.id) {
    let fallback = previousLast;
    if (!fallback && Array.isArray(cached)) {
      fallback = [...cached].sort(compareMsg).pop() || null;
    }
    if (fallback) state.lastMessages.set(row.room_id, fallback);
    else state.lastMessages.delete(row.room_id);
  }
  if (state.activeRoomId === row.room_id) renderMessages(true, true);
  renderRooms();
}
function cancelUpload(id) {
  const u = state.uploads.get(id);
  if (!u || u.cancelled) return;
  u.cancelled = true;
  // 点 × 立刻撤下本地消息，不等上传中止，也不等网络回执
  removeLocalUploadMessage(u.row, u.previousLast);
  if (u.uploadedUrl) void api.deleteStoredFile(u.uploadedUrl);
  u.controller.abort(); // 额度退还与剩余清理由 sendMessage 的 catch 兜底
  toast('已取消上传');
}
function updateUploadProgress(id, loaded, total) {
  const u = state.uploads.get(id);
  if (!u) return;
  u.loaded = loaded;
  if (total) u.total = total;
  const pct = u.total ? Math.min(100, Math.round(u.loaded / u.total * 100)) : 0;
  const text = `${formatBytes(u.loaded)} / ${formatBytes(u.total)} · ${pct}%`;
  const safeId = (window.CSS?.escape ? CSS.escape(id) : id.replace(/[^a-zA-Z0-9_-]/g, '\\$&'));
  const inline = document.querySelector(`.chat-msg[data-id="${safeId}"] .file-card.uploading, .chat-msg[data-id="${safeId}"] .upload-image-wrap`);
  if (inline) {
    const meta = inline.querySelector('.upload-meta');
    if (meta) meta.textContent = text;
    const pctText = inline.querySelector('.upload-pct');
    if (pctText) pctText.textContent = pct + '%';
    const bar = inline.querySelector('.upload-bar i');
    if (bar) bar.style.width = pct + '%';
  }
}

/* ========================= 消息发送 ========================= */
function syncPendingMentions() {
  const text = $('messageInput')?.value || '';
  state.pendingMentions = new Set([...state.pendingMentions].filter(id => {
    const p = state.profiles.get(id);
    const name = p?.display_name || p?.username || uidShort(id);
    return name && text.includes(`@${name}`);
  }));
}

function insertMention(id) {
  const p = state.profiles.get(id);
  const name = p?.display_name || p?.username || uidShort(id);
  const input = $('messageInput');
  if (!input) return;
  const token = `@${name} `;
  const start = input.selectionStart ?? input.value.length;
  const end = input.selectionEnd ?? start;
  const before = input.value.slice(0, start);
  const after = input.value.slice(end);
  const prefix = before && !/\s$/.test(before) ? ' ' : '';
  input.value = before + prefix + token + after;
  const caret = (before + prefix + token).length;
  input.focus();
  input.setSelectionRange(caret, caret);
  autoResize(input);
  state.pendingMentions.add(id);
  syncSendState();
  closeMentionPanel();
}

function closeMentionPanel() {
  $('mentionPanel')?.classList.add('hide');
}
function openMentionPicker() {
  const panel = $('mentionPanel');
  if (!panel) return;
  if (!panel.classList.contains('hide')) { closeMentionPanel(); return; }
  if (!state.user || !state.activeRoomId) { toast('请先选择会话', 'err'); return; }
  const room = state.rooms.find(r => r.id === state.activeRoomId);
  const ids = roomMemberIds(room).filter(id => id !== state.user.id);
  if (!ids.length) { toast('当前会话没有可提醒的成员', 'err'); return; }
  panel.innerHTML = ids.map(id => {
    const p = state.profiles.get(id) || { id, display_name: uidShort(id) };
    return `<button type="button" class="mention-row" data-mention-id="${escapeHtml(id)}">
      ${avatarHtml(p, 'avatar')}<span>${escapeHtml(p.display_name || uidShort(id))}${isBotProfile(p) ? ' · 机器人' : ''}</span>
    </button>`;
  }).join('');
  panel.classList.remove('hide');
  $('emojiPanel')?.classList.add('hide');
  panel.querySelectorAll('[data-mention-id]').forEach(btn =>
    btn.addEventListener('click', () => insertMention(btn.dataset.mentionId)));
}

async function sendMessage() {
  if (state.sending) return;
  if (!state.user || !state.activeRoomId) { toast('请先登录并选择会话', 'err'); return; }
  if (String(state.activeRoomId).startsWith('pending:')) { toast('会话准备中，请稍候', 'err'); return; }
  const activeRoom = state.rooms.find(r => r.id === state.activeRoomId);
  if (activeRoom?.kind === 'dm') {
    const peer = (activeRoom.members || []).find(m => m !== state.user.id);
    if (peer && !isFriend(peer)) { toast('请先添加对方为好友', 'err'); return; }
  }
  if (activeMuteUntil()) {
    toast('你已被禁言，请稍后再发消息', 'err');
    return;
  }
  const input = $('messageInput');
  const content = input.value.trim();
  syncPendingMentions();
  const mentionIds = [...state.pendingMentions];
  const att = state.attachment;
  const quoteAtSend = state.quote;
  if (!content && !att) return;

  state.sending = true;
  syncSendState();
  let uploaded = null;
  let quotaUsed = false;
  let row = null;
  let controller = null;
  let previousLast = null;
  let localPreview = null;
  try {
    // ① 点击即上屏：先做一条纯本地的乐观消息。此时不写数据库，别人看不到。
    localPreview = att?.kind === 'image' ? URL.createObjectURL(att.file) : null;
    row = {
      id: crypto.randomUUID(),
      room_id: state.activeRoomId,
      user_id: state.user.id,
      content: encodeQuote(content, quoteAtSend),
      kind: att ? att.kind : 'text',
      file_url: null,
      file_name: att?.name || null,
      file_size: att?.size || null,
      created_at: new Date().toISOString(),
      ...(mentionIds.length ? { mentions: mentionIds } : {}),
      ...(localPreview ? { localPreview } : {}),
      ...(att ? { uploading: true, uploaded: 0 } : {})
    };
    state.sentIds.add(row.id);
    insertMsgSorted(state.messages, row);
    previousLast = state.lastMessages.get(row.room_id) || null;
    state.lastMessages.set(row.room_id, row);
    const cached = state.messageCache.get(row.room_id);
    if (cached && !cached.some(m => m.id === row.id)) insertMsgSorted(cached, row);
    appendMessage(row);
    scrollBottom();
    renderRooms();
    input.value = '';
    autoResize(input);
    state.pendingMentions.clear();
    // 上传可能很慢，期间不阻塞继续输入/发送其它消息
    state.sending = false;
    syncSendState();

    if (att) {
      // 发送后立刻收起底部附件条；进度改为只显示在聊天里的上传卡片
      clearAttachment();
      controller = new AbortController();
      state.uploads.set(row.id, { id: row.id, row, previousLast, name: att.name || '上传中', loaded: 0, total: att.size || 0, controller });
    }

    // ② 附件只在真正发送时上传；额度校验与存储签名并行，少一次串行网络往返
    const plan = att?.file ? await api.createUploadPlan(att.file, state.user.id) : null;
    const quotaTask = (att?.kind === 'file' && att.size > 0)
      ? api.consumeQuota(state.user.id, att.size).then((quota) => {
          if (quota?.used != null) {
            state.wallet = { ...(state.wallet || {}), dailyUsed: quota.used };
            renderWalletHints();
          }
          return quota;
        })
      : null;

    let quota = null;
    if (quotaTask && plan?.signed) {
      // allSettled 保证两条请求同时发出，且一方失败不会留下未处理的 Promise
      const [quotaRes, signRes] = await Promise.allSettled([quotaTask, plan.signed]);
      if (quotaRes.status === 'rejected') {
        throw new Error('额度校验失败：' + (quotaRes.reason?.message || '请稍后重试'));
      }
      quota = quotaRes.value;
      if (signRes.status === 'rejected') {
        if (quota?.ok) void api.refundQuota(state.user.id, att.size);
        throw new Error('上传失败：' + (signRes.reason?.message || '签名失败'));
      }
      plan.signed = Promise.resolve(signRes.value); // 复用已完成的签名，不再重复请求
    } else if (quotaTask) {
      try { quota = await quotaTask; }
      catch (err) { throw new Error('额度校验失败：' + err.message); }
    } else if (plan?.signed) {
      try { plan.signed = Promise.resolve(await plan.signed); }
      catch (err) { throw new Error('上传失败：' + err.message); }
    }

    if (quota && !quota.ok) {
      throw new Error(quota.error || '今日文件额度不足，请升级凭证');
    }
    quotaUsed = !!quota?.ok;

    if (att?.file) {
      const onProgress = (loaded, total) => updateUploadProgress(row.id, loaded, total);
      uploaded = await api.upload(att.file, state.user.id, plan, onProgress, controller?.signal);
      row.file_url = uploaded.url;
      row.file_name = uploaded.name;
      row.file_size = uploaded.size;
      att.url = uploaded.url;
      att.name = uploaded.name;
      att.size = uploaded.size;
      const entry = state.uploads.get(row.id);
      if (entry) entry.uploadedUrl = uploaded.url; // 让 × 能删掉已上传的对象
    }
    // 上传完成后、写库前点 × 也要算取消
    if (controller?.signal.aborted) throw new Error('上传已取消');

    // ③ 上传完成后才写库：此刻其它客户端才会通过 Realtime 看到这条消息
    const payload = { ...row };
    delete payload.uploading;
    delete payload.uploaded;
    delete payload.localPreview;
    const saved = await api.sendMessage(payload);
    // 写库期间点了 ×：把刚落库的消息和存储对象一并删掉，对方不会看到残留
    if (controller?.signal.aborted && saved?.id) {
      void api.deleteMessage(saved.id).then(() => state.sentIds.delete(row.id));
      if (uploaded?.url) void api.deleteStoredFile(uploaded.url);
      return;
    }
    if (saved?.created_at) {
      reconcileOptimistic(saved);
      if (localPreview) setTimeout(() => URL.revokeObjectURL(localPreview), 3000);
    }
    // 附件条已在点击发送时清空；引用可能已被用户重新选择，只清理发送时那一份
    if (state.quote === quoteAtSend) clearQuote(false);
  } catch (err) {
    if (localPreview) URL.revokeObjectURL(localPreview);
    const alreadyCancelled = !!(row && state.uploads.get(row.id)?.cancelled);
    const cancelled = alreadyCancelled || /取消/.test(err?.message || '');
    // 上传成功但消息写库失败：删掉刚上传的对象并退回额度，避免残留
    if (uploaded?.url) await api.deleteStoredFile(uploaded.url);
    if (quotaUsed && att?.kind === 'file' && att.size > 0) void api.refundQuota(state.user.id, att.size);
    if (att) att.url = null;
    if (!cancelled) {
      input.value = content;
      autoResize(input);
    }
    // 点 × 时已经即时提示过，这里不再重复弹 toast
    if (!alreadyCancelled) {
      toast(cancelled ? '已取消上传' : '发送失败：' + (err?.message || '请稍后重试'), cancelled ? '' : 'err');
    }
    if (row) {
      const cached = state.messageCache.get(row.room_id);
      if (cancelled) {
        // 取消：cancelUpload 已即时移除，这里兜底；sentIds 保留以吞掉写库竞态的 Realtime 回推
        removeLocalUploadMessage(row, previousLast);
      } else {
        // 失败：清掉上传中标记，保留消息并显示失败状态
        const mark = (arr) => {
          const m = arr.find(x => x.id === row.id);
          if (m) { delete m.uploading; delete m.uploaded; m.failed = true; }
        };
        mark(state.messages);
        if (cached) mark(cached);
        if (state.activeRoomId === row.room_id) renderMessages(true, true);
      }
    }
  } finally {
    if (row) state.uploads.delete(row.id);
    state.sending = false;
    syncSendState();
  }
}

function activeMuteUntil() {
  const raw = state.rooms.find(r => r.id === state.activeRoomId)?.muted_until?.[state.user?.id];
  const t = raw ? Date.parse(raw) : 0;
  return Number.isFinite(t) && t > Date.now() ? t : 0;
}
function formatMutedUntil(t) {
  return new Date(t).toLocaleString('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false
  });
}
function updateComposerMute() {
  const box = $('composer');
  if (!box) return;
  const t = activeMuteUntil();
  box.classList.toggle('is-muted', !!t);
  const banner = $('composerMuted');
  banner.classList.toggle('hide', !t);
  if (t) {
    $('composerMutedText').textContent =
      `您已被此群禁言至 ${formatMutedUntil(t)}，期间您不能在此群发任何消息！`;
  }
}
function syncSendState() {
  const preparing = String(state.activeRoomId || '').startsWith('pending:');
  const muted = !!activeMuteUntil();
  updateComposerMute();
  const ready = !!state.user && !!state.activeRoomId && !preparing && !muted && !state.sending
    && !!($('messageInput').value.trim() || state.attachment);
  $('sendBtn').disabled = !ready;
  $('sendBtn').classList.toggle('ready', ready);
}
function autoResize(node) {
  node.style.height = 'auto';
  node.style.height = Math.min(node.scrollHeight, 130) + 'px';
}

/* ========================= 文件传输凭证 / 签到 ========================= */
// 北京时间自然日：Supabase 服务端按 UTC 计日，前端用同一时区判断是否跨天
function beijingDay() {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit'
    }).format(new Date());
  } catch (_) {
    return new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
  }
}
let walletDay = '';

// 跨天后重新拉取钱包，刷新签到红点与当日额度；同一天内不重复请求
async function refreshWalletIfNewDay() {
  if (!state.user) { walletDay = ''; return; }
  const day = beijingDay();
  if (day === walletDay) return;
  walletDay = day;
  await loadWallet();
}

async function loadWallet() {
  if (!state.user) return;
  try {
    state.wallet = await api.getWallet(state.user.id);
    walletDay = beijingDay();
    renderWalletHints();
  } catch (err) { console.warn('钱包加载失败', err); }
}

function renderWalletHints() {
  const dot = $('signinDot');
  if (dot) dot.classList.toggle('hide', !!state.wallet?.signedToday);
}

function walletInfo() {
  const w = state.wallet;
  const tier = FILE_TIERS.find(t => t.id === w?.tier) || FILE_TIERS[0];
  const until = w?.tierUntil || null;
  const untilMs = until ? new Date(until).getTime() : 0;
  const active = tier.id !== 'basic' && !!untilMs && !Number.isNaN(untilMs) && untilMs > Date.now();
  return {
    tier,
    tierIndex: FILE_TIERS.indexOf(tier),
    active,
    coins: w?.pcoins ?? 0,
    used: w?.dailyUsed || 0,
    limit: w?.dailyLimit || tier.limit,
    single: w?.singleLimit || tier.limit,
    until: until,
    signed: !!w?.signedToday
  };
}

/* ========================= P币红包状态 ========================= */
function packetIdsOf(rows) {
  return [...new Set((rows || []).filter(m => m?.kind === 'redpacket' && m.packet_id).map(m => m.packet_id))];
}

// 拉取红包状态；force=true 用于领取/发送后刷新。缺数据也占位，避免反复请求。
async function ensureRedpackets(rows, force = false) {
  if (!state.user) return [];
  const all = packetIdsOf(rows);
  const ids = all.filter(id => force || !state.packets.has(id));
  const pending = ids.filter(id => !state.packetPending.has(id));
  if (!pending.length) return [];
  pending.forEach(id => state.packetPending.add(id));
  try {
    const list = await api.getRedpackets(state.user.id, pending);
    list.forEach(p => { if (p?.id) state.packets.set(p.id, p); });
    pending.forEach(id => { if (!state.packets.has(id)) state.packets.set(id, { id, claims: [] }); });
    return list;
  } catch (err) {
    console.warn('红包状态加载失败', err);
    return [];
  } finally {
    pending.forEach(id => state.packetPending.delete(id));
  }
}

// 领取/发送后：强制刷新红包状态并重绘（静默、保持滚动位置，不重播入场动画）
async function refreshRedpacketStates(rows) {
  await ensureRedpackets(rows || state.messages, true);
  if (state.activeRoomId) renderMessages(true, true);
  await loadWallet();
}

async function openFilePass() {
  if (!state.user) { openAuth(); return; }
  // 先用缓存立即弹窗（避免等网络请求才显示）；后台刷新余额后只更新数字节点
  const info = walletInfo();
  const pct = info.limit ? Math.min(100, Math.round(info.used / info.limit * 100)) : 0;
  const untilText = info.until ? ` · 有效期至 ${new Date(info.until).toLocaleDateString('zh-CN')}` : '';
  openModal('文件传输凭证', `
    <div class="pass-head">
      <span class="pass-coins"><svg class="ico"><use href="#i-coin"></use></svg><span data-wallet-coins>${info.coins}</span> P币</span>
      <div class="pass-progress-wrap">
        <div class="pass-progress-top"><span>今日已用 ${formatBytes(info.used)} / ${formatBytes(info.limit)}</span><span>${pct}%</span></div>
        <div class="pass-progress"><i style="width:${pct}%"></i></div>
      </div>
    </div>
    <div class="pass-grid">${FILE_TIERS.map((t, idx) => {
      const active = t.id === info.tier.id;
      const premium = t.id === 'supreme';
      // 升级补差价：已有未过期付费凭证时，只升到更高档，且只付差价、有效期不变
      const isUpgrade = info.active && idx > info.tierIndex;
      const isLocked = info.active && idx < info.tierIndex; // 未过期不能买更低档
      const diff = Math.max(0, t.price - info.tier.price);
      const priceHtml = t.price === 0
        ? '<span class="pass-price">免费<small>/ 永久</small></span>'
        : isUpgrade
          ? `<span class="pass-price">${diff}<small>P币 补差价</small></span>`
          : `<span class="pass-price">${t.price}<small>P币 / 月</small></span>`;
      const btn = active
        ? '<button class="pass-plan-btn" disabled>当前使用</button>'
        : t.price === 0
          ? '<button class="pass-plan-btn" disabled>免费使用</button>'
          : isLocked
            ? `<button class="pass-plan-btn" disabled title="当前凭证未过期，到期后可重新购买">到期后可购</button>`
            : isUpgrade
              ? `<button class="pass-plan-btn primary" data-buy="${t.id}" data-diff="${diff}">补差价升级</button>`
              : `<button class="pass-plan-btn primary" data-buy="${t.id}">立即订阅</button>`;
      const rows = [`每天 ${formatBytes(t.limit)} 文件额度`, `单文件最大 ${formatBytes(t.limit)}`, ...t.features];
      const features = rows.map((f, i) => {
        const negative = /不支持|不能|不可/.test(f);
        return `
        <div class="pass-feature">
          <span class="fi${negative ? ' off' : ''}"><svg class="ico"><use href="#i-${negative ? 'close' : i === 0 ? 'file' : 'check'}"></use></svg></span>
          <span class="${i === 0 ? 'pass-feature-main' : ''}${negative ? ' pass-feature-off' : ''}">${f}</span>
        </div>`;
      }).join('');
      const crown = premium ? '<span class="pass-crown"><svg class="ico"><use href="#i-crown"></use></svg></span>' : '';
      return `<div class="pass-card ${active ? 'active' : ''} ${premium ? 'premium' : ''}" data-tier="${t.id}">
        ${premium ? '<span class="pass-glow"></span>' : ''}
        <div class="pass-plan-head">
          ${crown}<h4>${t.name}${active ? '<span class="pass-badge">使用中</span>' : ''}</h4>
          <p class="pass-plan-sub">${t.subtitle}</p>
        </div>
        ${priceHtml}
        ${btn}
        <div class="pass-divider"></div>
        ${features}
      </div>`;
    }).join('')}</div>
    <p class="pass-note">当前：${info.tier.name}${untilText}。${info.active ? '凭证未过期时可升级到更高档，只需补齐差价，原有有效期不变；到期前无法购买相同或更低档位。' : '付费凭证有效期 1 个月，到期自动回到基础版；'}每日额度每天 0 点重置；文件发送 24 小时后自动清除。P币可通过每日签到获得（随机 1-5 个）。</p>
  `, [{ label: '关闭' }]);
  const box = $('modalBox');
  if (box) box.classList.add('pass-modal');
  $('modalBody').querySelectorAll('[data-buy]').forEach(btn =>
    btn.addEventListener('click', () => void buyPass(btn.dataset.buy)));
  // 后台静默刷新余额：弹窗已显示，不阻塞点击；只更新数字节点不重建 DOM
  void refreshModalWalletCoins();
}

// 弹窗打开后后台刷新钱包，只更新带 data-wallet-coins 的数字节点（不重建弹窗、不闪、不丢输入）
async function refreshModalWalletCoins() {
  if (!state.user) return;
  try {
    await loadWallet();
  } catch (_) { return; }
  if ($('modalMask').classList.contains('hide')) return;
  const coins = state.wallet?.pcoins ?? 0;
  $('modalBody').querySelectorAll('[data-wallet-coins]').forEach(el => { el.textContent = String(coins); });
}

async function buyPass(tierId) {
  const t = FILE_TIERS.find(x => x.id === tierId);
  if (!t) return;
  const btn = $('modalBody').querySelector(`[data-buy="${tierId}"]`);
  const originalText = btn?.textContent || '立即订阅';
  if (btn) { btn.disabled = true; btn.textContent = '处理中…'; }
  try {
    const res = await api.buyTier(state.user.id, tierId);
    if (!res?.ok) {
      toast(res?.error || '购买失败', 'err');
      if (btn) { btn.disabled = false; btn.textContent = originalText; }
      return;
    }
    toast(res.upgraded ? `升级成功，${t.name}已生效（补差价 ${res.paid ?? 0} P币，有效期不变）` : `购买成功，${t.name}已生效`, 'ok');
    await loadWallet();
    openFilePass();
  } catch (err) {
    toast('购买失败：' + err.message, 'err');
    if (btn) { btn.disabled = false; btn.textContent = originalText; }
  }
}

async function openSignin() {
  if (!state.user) { openAuth(); return; }
  // 先用缓存立即弹窗，后台刷新余额
  const info = walletInfo();
  openModal('每日签到', `
    <div class="signin-hero">
      <svg class="ico"><use href="#i-gift"></use></svg>
      <h3 data-signin-title>${info.signed ? '今日已签到' : '每日签到领 P币'}</h3>
      <p data-signin-desc>${info.signed ? '明天再来，继续积累 P币' : '每天可签到一次，随机获得 1-5 个 P币'}</p>
    </div>
    <div class="signin-reward">当前余额 <b data-wallet-coins>${info.coins}</b> P币</div>
  `, info.signed ? [{ label: '知道了' }] : [
    { label: '取消' },
    { label: '立即签到', kind: 'primary', handler: () => void doSignin() }
  ]);
  void refreshModalWalletCoins();
}

async function doSignin() {
  try {
    const res = await api.signin(state.user.id);
    if (!res?.ok) { toast(res?.error || '签到失败', 'err'); return; }
    closeMask('modalMask');
    toast(`签到成功，获得 ${res.gained} P币`, 'ok');
    await loadWallet();
  } catch (err) { toast('签到失败：' + err.message, 'err'); }
}

/* ========================= P币红包交互 ========================= */
let rpMode = 'random';

async function openSendRedpacket() {
  if (!state.user) { openAuth(); return; }
  if (!state.activeRoomId || String(state.activeRoomId).startsWith('pending:')) {
    toast('请先选择一个会话', 'err'); return;
  }
  // 先用缓存立即弹窗，后台刷新余额（红包表单有输入，绝不能重建 DOM）
  const info = walletInfo();
  rpMode = 'random';
  openModal('发P币红包', `
    <div class="rp-form">
      <div class="rp-balance">
        <span>我的余额 <b data-wallet-coins>${info.coins}</b> P币</span>
        ${info.signed ? '<span>今日已签到</span>' : '<button type="button" class="text-btn" id="rpSignin">去签到</button>'}
      </div>
      <label class="rp-field"><span>红包金额（P币）</span>
        <input type="number" id="rpTotal" min="1" step="1" inputmode="numeric" placeholder="最少 1 P币"></label>
      <label class="rp-field"><span>红包份数</span>
        <input type="number" id="rpCount" min="1" max="100" step="1" inputmode="numeric" value="1"></label>
      <div class="rp-field">
        <span>分配方式</span>
        <div class="rp-mode-row">
          <button type="button" class="rp-mode-btn active" data-mode="random">拼手气</button>
          <button type="button" class="rp-mode-btn" data-mode="equal">平均分配</button>
        </div>
      </div>
      <label class="rp-field"><span>祝福语</span>
        <input type="text" id="rpBlessing" maxlength="60" placeholder="恭喜发财，大吉大利"></label>
      <p class="rp-note">红包 24 小时内有效，超时未领取的部分自动退还；每人限领一次。</p>
    </div>
  `, [
    { label: '取消' },
    { label: '塞钱进红包', kind: 'primary', handler: () => doSendRedpacket() }
  ]);
  $('modalBody').querySelectorAll('[data-mode]').forEach(b => {
    b.addEventListener('click', () => {
      rpMode = b.dataset.mode;
      $('modalBody').querySelectorAll('[data-mode]').forEach(x => x.classList.toggle('active', x === b));
    });
  });
  $('rpSignin')?.addEventListener('click', () => { closeMask('modalMask'); void openSignin(); });
  $('rpTotal')?.focus();
  void refreshModalWalletCoins();
}

async function doSendRedpacket() {
  const total = parseInt($('rpTotal')?.value, 10);
  const count = parseInt($('rpCount')?.value || '1', 10);
  const blessing = ($('rpBlessing')?.value || '').trim() || '恭喜发财，大吉大利';
  if (!Number.isFinite(total) || total < 1) { toast('请输入红包金额', 'err'); return; }
  if (!Number.isFinite(count) || count < 1 || count > 100) { toast('份数需在 1-100 之间', 'err'); return; }
  if (total < count) { toast('P币不够分，每份至少 1 P币', 'err'); return; }

  const messageId = crypto.randomUUID();
  try {
    const res = await api.sendRedpacket({
      userId: state.user.id, roomId: state.activeRoomId,
      total, count, blessing, mode: rpMode, messageId
    });
    if (!res?.ok) { toast(res?.error || '发红包失败', 'err'); return; }

    const row = {
      id: res.messageId || messageId, room_id: state.activeRoomId,
      user_id: state.user.id, content: blessing, kind: 'redpacket',
      packet_id: res.packetId, file_url: null, file_name: null, file_size: null,
      // 乐观行必须有本地时间，否则排序落到最前并显示 Invalid Date；
      // Realtime 回执到达后由 reconcileOptimistic 用服务端时间校正
      created_at: new Date().toISOString()
    };
    // 先乐观落一条，Realtime 回执由 sentIds + reconcileOptimistic 校正
    state.sentIds.add(row.id);
    insertMsgSorted(state.messages, row);
    state.lastMessages.set(row.room_id, row);
    const cached = state.messageCache.get(row.room_id);
    if (cached && !cached.some(m => m.id === row.id)) insertMsgSorted(cached, row);
    state.packets.set(res.packetId, {
      id: res.packetId, roomId: row.room_id, senderId: state.user.id,
      total, count, claimedCount: 0, claimedAmount: 0,
      blessing, mode: rpMode, refunded: false, claims: [],
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 24 * 3600 * 1000).toISOString()
    });
    void ensureRedpackets([row], true); // 用服务端时间校正有效期
    closeMask('modalMask');
    appendMessage(row);
    scrollBottom();
    renderRooms();
    clearQuote(false);
    await loadWallet();
    toast(`已发出 ${count} 个红包，共 ${total} P币`, 'ok');
  } catch (err) {
    toast('发红包失败：' + (err?.message || '请稍后重试'), 'err');
  }
}

let rpModalPacketId = null;

// 只生成红包弹窗内容，不碰底部按钮（后台刷新后局部更新用）
function redpacketModalBody(packetId, msgId) {
  const p = state.packets.get(packetId) || { claims: [], blessing: '' };
  const info = redpacketInfo({ packet_id: packetId, id: msgId, content: p.blessing || '' });
  const claims = p.claims || [];
  const mine = info.myClaim;
  const rows = claims.length
    ? claims.map(c => `<div class="rp-claim-row ${c.userId === state.user.id ? 'me' : ''}">
        ${avatarHtml(state.profiles.get(c.userId) || { id: c.userId, display_name: c.name || '用户' }, 'avatar avatar-sm')}
        <span class="rp-who">${escapeHtml(c.name || '用户')}</span>
        <span class="rp-time">${formatTime(c.createdAt)}</span>
        <b>${Number(c.amount) || 0} P币</b>
      </div>`).join('')
    : '<p class="rp-note" style="text-align:center;padding:16px 0">还没有人领取，快来抢第一个</p>';
  const until = p.expiresAt
    ? new Date(p.expiresAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
    : '24 小时后';
  const sub = mine ? `你领到了 ${mine.amount} P币`
    : info.expired ? '红包已过期'
      : info.finished ? '红包已领完' : '点击领取，手慢无';
  return {
    canClaim: !mine && !info.expired && !info.finished && !!p.id,
    html: `
    <div class="rp-detail-hero">
      <svg class="ico"><use href="#i-redpacket"></use></svg>
      <h3>${escapeHtml(p.blessing || '恭喜发财，大吉大利')}</h3>
      <small>${escapeHtml(sub)}</small>
    </div>
    <div class="rp-detail-stat">
      <span>共 <b>${Number(p.total) || 0}</b> P币</span>
      <span><b>${Number(p.claimedCount) || claims.length}</b> / ${Number(p.count) || 0} 已领</span>
    </div>
    <div class="rp-detail-divider"></div>
    <div class="rp-claim-list">${rows}</div>
    <p class="rp-note">${info.expired
      ? '红包已过期，未领取的 P币已退还给发红包的人。'
      : `有效期至 ${escapeHtml(until)}，每人限领一次。`}</p>`
  };
}

function renderRedpacketModal(packetId, msgId) {
  const view = redpacketModalBody(packetId, msgId);
  openModal('P币红包', view.html, view.canClaim ? [
    { label: '关闭' },
    { label: '领取红包', kind: 'primary', handler: () => doClaimRedpacket(packetId) }
  ] : [{ label: '关闭' }]);
}

async function openRedpacket(packetId, msgId) {
  if (!state.user) { openAuth(); return; }
  if (!packetId) return;
  // 先用本地缓存立即弹窗，不等网络；否则点击后要等 RPC 返回才出现，像点不动
  rpModalPacketId = packetId;
  renderRedpacketModal(packetId, msgId);
  // 后台静默刷新这一个红包的状态，回来后只改内容不改按钮，避免打断点击"领取"
  void ensureRedpackets([{ kind: 'redpacket', packet_id: packetId }], true).then(() => {
    if (rpModalPacketId !== packetId || $('modalMask').classList.contains('hide')) return;
    const view = redpacketModalBody(packetId, msgId);
    $('modalBody').innerHTML = view.html;
  });
}

async function doClaimRedpacket(packetId) {
  try {
    const res = await api.claimRedpacket(state.user.id, packetId);
    if (!res?.ok) toast(res?.error || '领取失败', res?.already ? 'ok' : 'err');
    else toast(`抢到 ${res.gained} P币！`, 'ok');
    closeMask('modalMask');
    await refreshRedpacketStates();
  } catch (err) {
    toast('领取失败：' + (err?.message || '请稍后重试'), 'err');
  }
}

/* ========================= 弹窗 ========================= */
function openModal(title, bodyHtml, actions = []) {
  const box = $('modalBox');
  if (box) box.classList.remove('pass-modal', 'docs-modal');
  $('modalTitle').textContent = title;
  $('modalBody').innerHTML = bodyHtml;
  const foot = $('modalFoot');
  foot.innerHTML = '';
  modalActions = {};
  let busy = false;
  actions.forEach((a, i) => {
    const btnClass = a.kind === 'primary' ? 'primary-btn' : a.kind === 'danger' ? 'danger-solid-btn' : 'soft-btn';
    const btn = el('button', btnClass, escapeHtml(a.label));
    // 未指定 handler 的按钮（取消/关闭）默认关闭弹窗
    btn.addEventListener('click', async () => {
      if (busy) return; // 防止连点重复提交（如连续创建多个群）
      if (typeof a.handler === 'function') {
        busy = true;
        foot.querySelectorAll('button').forEach(b => { b.disabled = true; });
        try { await a.handler(); }
        finally {
          busy = false;
          foot.querySelectorAll('button').forEach(b => { b.disabled = false; });
        }
      } else closeMask('modalMask');
    });
    modalActions[i] = a.handler;
    foot.appendChild(btn);
  });
  $('modalMask').classList.remove('hide');
}
function closeMask(id) { $(id).classList.add('hide'); }

function setAuthTab(tab) {
  document.querySelectorAll('[data-auth-tab]').forEach(b =>
    b.classList.toggle('active', b.dataset.authTab === tab));
  const register = tab === 'register';
  $('authExtraFields').classList.toggle('hide', !register);
  $('authSubmit').textContent = register ? '注册并登录' : '登录';
  $('authFoot').textContent = register
    ? '注册后自动登录 · 密码至少 4 位'
    : '已有账号直接登录 · 新账号请切换到「注册」';
  $('authUsername').placeholder = register ? '设置用户名，用于登录和好友搜索' : '输入已注册的用户名';
  $('authPassword').placeholder = register ? '设置至少 4 位密码' : '输入账号密码';
  $('authMessage').textContent = '';
  $('authMessage').className = 'form-msg';
}

function openAuth() {
  $('authMask').classList.remove('hide');
  setAuthTab('login');
  state.pendingAvatarUrl = null;
  $('authUsername').value = '';
  $('authPassword').value = '';
  $('authName').value = '';
  const preview = $('authAvatarPreview');
  preview.removeAttribute('src'); preview.hidden = true;
  $('authAvatarFile').value = '';
}

async function doAuth() {
  const tab = document.querySelector('[data-auth-tab].active')?.dataset.authTab || 'login';
  const username = $('authUsername').value.trim();
  const nickname = $('authName').value.trim();
  const password = $('authPassword').value;
  const msg = $('authMessage');
  if (!username) { msg.className = 'form-msg err'; msg.textContent = '请输入用户名'; return; }
  if (!password || password.length < 4) { msg.className = 'form-msg err'; msg.textContent = '请输入至少 4 位密码'; return; }
  msg.className = 'form-msg'; msg.textContent = '处理中…';
  try {
    const profile = tab === 'register'
      ? await api.register(username, password, nickname, state.pendingAvatarUrl)
      : await api.signIn(username, password);
    closeMask('authMask');
    await signedIn(profile);
    toast(tab === 'register'
      ? `账号已创建，欢迎，${profile.display_name || profile.username}`
      : `欢迎回来，${profile.display_name || profile.username}`, 'ok');
  } catch (err) {
    msg.className = 'form-msg err';
    msg.textContent = err.message || '操作失败';
  }
}

// 群主编辑群资料（名称 + 头像）
function openEditRoom() {
  const room = state.rooms.find(r => r.id === state.activeRoomId);
  if (!isRoomOwner(room)) return;
  openModal('编辑群资料', `
    <label class="field"><span>群名称</span><input id="editRoomName" maxlength="40" placeholder="输入群名称" value="${escapeHtml(roomTitle(room))}"></label>
    <label class="field"><span>群头像（选填）</span>
      <span class="avatar-upload-row">
        <img class="avatar-upload-preview" id="editRoomAvatarPreview" alt="群头像预览" ${room.avatar_url ? `src="${escapeHtml(room.avatar_url)}"` : 'hidden'}>
        <input type="file" id="editRoomAvatarFile" accept="image/*">
      </span>
    </label>`, [
    { label: '取消' },
    { label: '保存', kind: 'primary', handler: () => void saveRoom() }
  ]);

  let avatarUrl = room.avatar_url || null;
  $('editRoomAvatarFile').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      toast('头像上传中…');
      avatarUrl = await api.uploadAvatar(file);
      const preview = $('editRoomAvatarPreview');
      if (preview) { preview.src = avatarUrl; preview.hidden = false; }
      toast('头像已就绪', 'ok');
    } catch (err) { toast('头像上传失败：' + err.message, 'err'); }
  });

  async function saveRoom() {
    const name = $('editRoomName').value.trim();
    if (!name) { toast('请输入群名称', 'err'); return; }
    try {
      await api.ownerUpdateRoom(state.user.id, room.id, { name, avatar_url: avatarUrl });
      room.name = name;
      if (avatarUrl) room.avatar_url = avatarUrl;
      closeMask('modalMask');
      renderAll();
      toast('群资料已保存', 'ok');
    } catch (err) { toast('保存失败：' + err.message, 'err'); }
  }
}

// 群主编辑群公告
function openEditNotice() {
  const room = state.rooms.find(r => r.id === state.activeRoomId);
  if (!isRoomOwner(room) || room?.kind === 'dm') return;
  const current = state.notices.find(n => n.room_id === room.id && n.title === '群公告');
  openModal('编辑群公告', `
    <label class="field"><span>公告内容</span>
      <textarea id="editNoticeText" rows="6" maxlength="1000" placeholder="输入群公告内容，留空则清除公告">${escapeHtml(current?.content || '')}</textarea>
    </label>`, [
    { label: '取消' },
    { label: '保存', kind: 'primary', handler: () => void saveNotice() }
  ]);

  async function saveNotice() {
    const content = $('editNoticeText').value.trim();
    try {
      await api.ownerSetNotice(state.user.id, room.id, content);
      state.notices = state.notices.filter(n => !(n.room_id === room.id && n.title === '群公告'));
      if (content) {
        state.notices.unshift({
          id: 'local:' + Date.now(), room_id: room.id, title: '群公告', content,
          created_by: state.user.id, created_at: new Date().toISOString()
        });
      }
      closeMask('modalMask');
      renderAll();
      toast('群公告已保存', 'ok');
    } catch (err) { toast('保存失败：' + err.message, 'err'); }
  }
}

// 群主解散群聊：删除群及全部消息/公告，所有成员退出
function openDissolveGroup() {
  const room = state.rooms.find(r => r.id === state.activeRoomId);
  if (!isRoomOwner(room) || room?.kind !== 'group') return;
  openModal('解散群聊', `
    <p class="danger-hint">确定要解散「${escapeHtml(roomTitle(room))}」吗？</p>
    <p class="danger-sub">解散后该群聊的所有消息、公告将被永久删除，所有成员都会被移出，此操作无法撤销。</p>`, [
    { label: '取消' },
    { label: '确认解散', kind: 'danger', handler: async () => {
      try {
        await api.dissolveGroup(state.user.id, room.id);
        // 清理本地状态
        state.messageCache.delete(room.id);
        state.lastMessages.delete(room.id);
        state.noticeDismissed.delete(room.id);
        state.notices = state.notices.filter(n => n.room_id !== room.id);
        state.rooms = state.rooms.filter(r => r.id !== room.id);
        if (state.activeRoomId === room.id) {
          state.activeRoomId = state.rooms[0]?.id || null;
          state.messages = state.messageCache.get(state.activeRoomId) || [];
        }
        closeMask('modalMask');
        $('viewChat').classList.remove('aside-open');
        renderAll();
        toast('群聊已解散', 'ok');
      } catch (err) { toast('解散失败：' + err.message, 'err'); }
    } }
  ]);
}

// 退出群聊：普通成员/管理员可用；群主只能解散（不显示退群入口）
function openLeaveGroup() {
  const room = state.rooms.find(r => r.id === state.activeRoomId);
  if (!room || room.kind !== 'group' || !state.user) return;
  if (isRoomOwner(room)) { toast('群主请使用「解散群聊」', 'err'); return; }
  openModal('退出群聊', `
    <p class="danger-hint">确定要退出「${escapeHtml(roomTitle(room))}」吗？</p>
    <p class="danger-sub">退出后你将不再收到该群消息，需由群内成员重新邀请才能加入。你的管理员身份会一并解除。</p>`, [
    { label: '取消' },
    { label: '确认退出', kind: 'danger', handler: async () => {
      try {
        const res = await api.groupMemberAction(state.user.id, room.id, 'leave', state.user.id);
        // 清理本地状态并切换到其它会话
        state.messageCache.delete(room.id);
        state.lastMessages.delete(room.id);
        state.unreadIds.delete(room.id);
        state.noticeDismissed.delete(room.id);
        state.notices = state.notices.filter(n => n.room_id !== room.id);
        state.rooms = state.rooms.filter(r => r.id !== room.id);
        if (state.activeRoomId === room.id) {
          state.activeRoomId = state.rooms[0]?.id || null;
          state.messages = state.messageCache.get(state.activeRoomId) || [];
        }
        if (res.fallback && res.notice) {
          // 回退模式下服务端未落库，本地补一条提示（仅自己可见）
          state.messageCache.set(room.id, [...(state.messageCache.get(room.id) || []), {
            id: `sys:${Date.now()}`, room_id: room.id, user_id: state.user.id,
            content: res.notice, kind: 'system', created_at: new Date().toISOString()
          }]);
        }
        closeMask('modalMask');
        $('viewChat').classList.remove('aside-open');
        renderAll();
        toast('已退出群聊', 'ok');
      } catch (err) { toast('退出失败：' + err.message, 'err'); }
    } }
  ]);
}

// 群成员管理：群主可设置管理员；群主/管理员可踢人；普通成员只能拉人
function openManageMembers() {
  const room = state.rooms.find(r => r.id === state.activeRoomId);
  if (!room || (room.kind !== 'group' && room.kind !== 'lobby') || !state.user) return;
  const uid = state.user.id;
  const myRole = roomRole(room, uid);
  if (myRole === 'none') return;
  const friendIds = state.friends.map(f => f.user_id === uid ? f.friend_id : f.user_id);

  const render = () => {
    const current = state.rooms.find(r => r.id === room.id) || room;
    const members = current.kind === 'lobby' ? roomMemberIds(current) : (current.members || []);
    const inviteIds = current.kind === 'lobby' ? [] : friendIds.filter(id => !members.includes(id));
    const nameOf = (p, id) => escapeHtml(p?.display_name || uidShort(id));
    const roleText = role => role === 'owner' ? '群主' : role === 'admin' ? '管理员' : '成员';
    const hint = myRole === 'owner'
      ? '你是群主：可设置/取消管理员，可踢出成员（含管理员）。'
      : myRole === 'admin'
        ? '你是管理员：可邀请好友、踢出普通成员；不能踢群主或其他管理员。'
        : '你是普通成员：只能邀请好友入群，不能踢人。';

    $('modalBody').innerHTML = `
      <p class="settings-hint">${hint}</p>
      <div class="aside-label">群成员 · ${members.length}</div>
      <div class="modal-list">${members.map(id => {
        const p = state.profiles.get(id);
        const role = roleText(roomRole(current, id));
        return `<div class="pick-row" data-member-id="${id}">${avatarHtml(p, 'avatar avatar-sm')}
          <span class="info"><b>${nameOf(p, id)}</b><small>${role}${current.member_titles?.[id] ? ' · ' + current.member_titles[id] : ''}</small></span>
          ${myRole === 'owner' && role === '成员' ? `<button class="small-btn" data-admin="${id}">设为管理员</button>` : ''}
          ${myRole === 'owner' && role === '管理员' && id !== uid ? `<button class="small-btn" data-unadmin="${id}">取消管理员</button>` : ''}
          ${myRole !== 'member' && id !== uid && role !== '群主' ? `<button class="small-btn" data-member-menu="${id}">管理</button>` : ''}
          ${current.kind !== 'lobby' && canKickMember(current, id) ? `<button class="small-btn danger" data-kick="${id}">踢出</button>` : ''}
        </div>`;
      }).join('')}</div>
      <div class="aside-label" style="margin-top:14px">邀请好友</div>
      ${inviteIds.length ? `<div class="modal-list">${inviteIds.map(id => {
        const p = state.profiles.get(id);
        return `<div class="pick-row">${avatarHtml(p, 'avatar avatar-sm')}
          <span class="info"><b>${nameOf(p, id)}</b><small>${p?.username ? '@' + escapeHtml(p.username) : uidShort(id)}</small></span>
          <button class="small-btn" data-invite="${id}">邀请</button>
        </div>`;
      }).join('')}</div>` : '<div class="empty-hint">没有可邀请的好友</div>'}`;

    $('modalBody').querySelectorAll('[data-kick]').forEach(btn =>
      btn.addEventListener('click', () => void changeMember('kick', btn.dataset.kick)));
    $('modalBody').querySelectorAll('[data-admin]').forEach(btn =>
      btn.addEventListener('click', () => void changeMember('admin', btn.dataset.admin)));
    $('modalBody').querySelectorAll('[data-unadmin]').forEach(btn =>
      btn.addEventListener('click', () => void changeMember('unadmin', btn.dataset.unadmin)));
    $('modalBody').querySelectorAll('[data-invite]').forEach(btn =>
      btn.addEventListener('click', () => void changeMember('invite', btn.dataset.invite)));
    $('modalBody').querySelectorAll('[data-member-menu]').forEach(btn =>
      btn.addEventListener('click', () => {
        const r = btn.getBoundingClientRect();
        openMemberMenu(btn.dataset.memberMenu, r.left, r.bottom);
      }));
  };

  // 本地即时插入一条群系统提示（服务端已落库；Realtime 推送同 id 消息会被去重）
  function showNoticeLocal(roomId, messageId, content) {
    if (!messageId || !content) return;
    const row = {
      id: messageId, room_id: roomId, user_id: uid,
      content, kind: 'system', created_at: new Date().toISOString()
    };
    state.lastMessages.set(roomId, row);
    const cached = state.messageCache.get(roomId);
    if (cached && !cached.some(m => m.id === row.id)) insertMsgSorted(cached, row);
    if (state.activeRoomId === roomId) {
      if (!state.messages.some(m => m.id === row.id)) {
        insertMsgSorted(state.messages, row);
        appendMessage(row);
      }
    }
  }

  async function changeMember(action, peerId) {
    const current = state.rooms.find(r => r.id === room.id);
    if (!current) return;
    if (action === 'kick' && !canKickMember(current, peerId)) { toast('你没有权限踢出该成员', 'err'); return; }
    const tips = { kick: '已移出群聊', invite: '已邀请入群', admin: '已设为管理员', unadmin: '已取消管理员' };

    if (action === 'kick' || action === 'invite') {
      const before = current;
      const members = action === 'kick'
        ? (current.members || []).filter(m => m !== peerId)
        : [...(current.members || []), peerId];
      const titles = { ...(current.member_titles || {}) };
      const mutes = { ...(current.muted_until || {}) };
      if (action === 'kick') { delete titles[peerId]; delete mutes[peerId]; }
      updateRoomLocal(room.id, {
        members,
        admins: action === 'kick' ? (current.admins || []).filter(a => a !== peerId) : current.admins,
        member_titles: titles,
        muted_until: mutes
      });
      render();
      toast(tips[action], 'ok');
      try {
        const res = await api.groupMemberAction(uid, room.id, action, peerId);
        state.rooms = state.rooms.map(r => r.id === room.id
          ? { ...r, members: res.members, admins: res.admins } : r);
        // 回退模式没有服务端提示，本地补一条，保证操作者能看到
        if (res.fallback) {
          const name = state.profiles.get(peerId)?.display_name || uidShort(peerId);
          const me = state.profiles.get(uid)?.display_name || '你';
          showNoticeLocal(room.id, `sys:${Date.now()}`,
            action === 'kick' ? `${name}被${me}踢出了群聊` : `${name}进入了群聊`);
        }
        render();
        refreshAfterMemberChange();
      } catch (err) {
        restoreRoomLocal(before);
        render();
        toast('操作失败：' + err.message, 'err');
      }
      return;
    }

    if (action === 'admin' || action === 'unadmin') {
      if (roomRole(current, uid) !== 'owner') { toast('只有群主可以设置管理员', 'err'); return; }
      const members = [...(current.members || [])];
      const admins = [...(current.admins || [])];
      const i = admins.indexOf(peerId);
      if (action === 'admin' && i < 0) admins.push(peerId);
      if (action === 'unadmin' && i >= 0) admins.splice(i, 1);
      const before = current;
      updateRoomLocal(room.id, { admins });
      render();
      toast(tips[action], 'ok');
      try {
        const updated = await api.updateRoom(room.id, { members, admins });
        state.rooms = state.rooms.map(r => r.id === room.id ? updated : r);
        render();
        refreshAfterMemberChange();
      } catch (err) {
        restoreRoomLocal(before);
        render();
        toast(/admins|column/i.test(err.message) ? '设置失败，请稍后重试' : '操作失败：' + err.message, 'err');
      }
    }
  }

  openModal('管理群成员', '', [{ label: '完成', kind: 'primary' }]);
  render();
}

function friendPickHtml(list, multi = true) {
  if (!list.length) return '<div class="empty-hint">暂无好友可选，请先添加好友</div>';
  return `<div class="modal-list">${list.map(id => {
    const p = state.profiles.get(id);
    return `<label class="pick-row"><input type="checkbox" value="${id}" ${multi ? '' : 'name="single"'}>
      ${avatarHtml(p, 'avatar avatar-sm')}<span class="info"><b>${escapeHtml(p?.display_name || uidShort(id))}</b>
      <small>@${escapeHtml(p?.username || uidShort(id))}</small></span></label>`;
  }).join('')}</div>`;
}
function pickedFriends(root) {
  return [...root.querySelectorAll('input[type=checkbox]:checked')].map(i => i.value);
}

function openCreateGroup() {
  const peers = state.friends.map(f => f.user_id === state.user.id ? f.friend_id : f.user_id);
  openModal('创建群聊', `
    <label class="field"><span>群名称</span><input id="groupName" maxlength="40" placeholder="例如：项目讨论组"></label>
    <div class="aside-label">选择成员</div>${friendPickHtml(peers)}`, [
    { label: '取消' },
    { label: '创建', kind: 'primary', handler: async () => {
      const name = $('groupName').value.trim();
      if (!name) { toast('请填写群名称', 'err'); return; }
      const members = pickedFriends($('modalBody'));
      // 群聊至少需要 3 人（自己 + 2 位好友）
      if (members.length < 2) { toast('创建群聊至少需要选择 2 位好友（共 3 人）', 'err'); return; }
      const room = await api.createRoom(state.user.id, { kind: 'group', name, members });
      closeMask('modalMask');
      state.activeRoomId = room.id;
      await loadMessages(room.id);
      renderAll();
      toast('群聊已创建', 'ok');
    } }
  ]);
}

function openPickDm() {
  const peers = state.friends.map(f => f.user_id === state.user.id ? f.friend_id : f.user_id);
  openModal('发起私聊', friendPickHtml(peers, false), [
    { label: '取消' },
    { label: '开始聊天', kind: 'primary', handler: async () => {
      const picked = pickedFriends($('modalBody'));
      if (!picked.length) { toast('请选择一个好友', 'err'); return; }
      closeMask('modalMask');
      void openDm(picked[0]);
    } }
  ]);
}

function dedupeDmRooms(peerId, keepRoom) {
  if (!keepRoom?.id) return;
  const dups = state.rooms.filter(r =>
    r.kind === 'dm' && !r.pending && r.id !== keepRoom.id && (r.members || []).includes(peerId));
  if (!dups.length) return;
  dups.forEach(r => {
    state.messageCache.delete(r.id);
    state.lastMessages.delete(r.id);
    markRoomRead(r.id);
  });
  state.rooms = state.rooms.filter(r => !dups.includes(r));
  if (dups.some(r => r.id === state.activeRoomId)) {
    state.activeRoomId = keepRoom.id;
    state.messages = state.messageCache.get(keepRoom.id) || [];
  }
  state.dmRooms.set(peerId, keepRoom);
}
async function resolveDmRoom(peerId, name) {
  const cached = state.dmRooms.get(peerId);
  if (cached && state.rooms.some(r => r.id === cached.id)) return cached;
  if (state.dmPromises.has(peerId)) return state.dmPromises.get(peerId);
  const task = (async () => {
    const room = await api.openDm(state.user.id, peerId, name || '私聊');
    if (room?.id) {
      dedupeDmRooms(peerId, room);
      if (!state.rooms.some(r => r.id === room.id)) state.rooms.unshift(room);
      state.dmRooms.set(peerId, room);
    }
    return room;
  })().finally(() => state.dmPromises.delete(peerId));
  state.dmPromises.set(peerId, task);
  return task;
}
function findDmRoom(peerId) {
  return state.dmRooms.get(peerId) || state.rooms.find(r =>
    r.kind === 'dm' && !r.pending && (r.members || []).includes(peerId)) || null;
}

function dropDmForPeer(peerId) {
  const rooms = state.rooms.filter(r =>
    r.kind === 'dm' && !r.pending && (r.members || []).includes(peerId));
  if (!rooms.length) return false;
  rooms.forEach(r => {
    state.messageCache.delete(r.id);
    state.lastMessages.delete(r.id);
    markRoomRead(r.id);
  });
  state.dmRooms.delete(peerId);
  state.rooms = state.rooms.filter(r => !rooms.includes(r));
  if (rooms.some(r => r.id === state.activeRoomId)) {
    state.activeRoomId = state.rooms[0]?.id || null;
    state.messages = state.messageCache.get(state.activeRoomId) || [];
  }
  return true;
}

async function openDm(peerId) {
  if (!state.user) { openAuth(); return; }
  if (!isFriend(peerId)) { toast('请先添加对方为好友', 'err'); return; }
  const previousRoom = state.activeRoomId;

  // 已打开过的私聊直接切过去，零网络等待
  const cached = findDmRoom(peerId);
  if (cached) {
    dedupeDmRooms(peerId, cached);
    state.dmRooms.set(peerId, cached);
    if (!state.rooms.some(r => r.id === cached.id)) state.rooms.unshift(cached);
    state.activeRoomId = cached.id;
    state.messages = state.messageCache.get(cached.id) || [];
    markRoomRead(cached.id);
    switchView('chat');
    renderChatView();
    void loadMessages(cached.id);
    return;
  }

  // 首次打开：立即切换到临时会话，数据库操作在后台完成
  const p = state.profiles.get(peerId);
  const tempId = `pending:${peerId}`;
  const tempRoom = {
    id: tempId, kind: 'dm', pending: true,
    name: p?.display_name || p?.username || '私聊',
    members: [state.user.id, peerId], created_by: state.user.id,
    created_at: new Date().toISOString()
  };
  state.rooms = [tempRoom, ...state.rooms.filter(r => r.id !== tempId)];
  state.activeRoomId = tempId;
  state.messages = [];
  markRoomRead(tempId);
  switchView('chat');
  renderChatView();

  try {
    const room = await resolveDmRoom(peerId, tempRoom.name);
    if (!room?.id) throw new Error('没有返回私聊会话');
    state.rooms = state.rooms.map(r => r.id === tempId ? room : r);
    state.activeRoomId = room.id;
    markRoomRead(room.id);
    state.dmRooms.set(peerId, room);
    renderChatView();
    await loadMessages(room.id);
  } catch (err) {
    state.rooms = state.rooms.filter(r => r.id !== tempId);
    state.activeRoomId = previousRoom;
    renderChatView();
    toast('发起私聊失败：' + err.message, 'err');
  }
}

function openAddFriend() {
  openModal('添加好友', `
    <label class="field"><span>用户名 / 昵称</span><input id="friendQuery" placeholder="输入关键词，自动搜索" maxlength="100" autocomplete="off"></label>
    <div id="searchResults" class="modal-list"><div class="empty-hint">输入关键词后自动搜索</div></div>`, [
    { label: '关闭' },
    { label: '搜索', kind: 'primary', handler: () => void runSearch() }
  ]);

  let timer = null;
  let seq = 0;
  const input = $('friendQuery');

  async function runSearch() {
    const q = input.value.trim();
    if (!q) { $('searchResults').innerHTML = '<div class="empty-hint">输入关键词后自动搜索</div>'; return; }
    const mine = ++seq;
    const box = $('searchResults');
    box.innerHTML = '<div class="empty-hint">搜索中…</div>';
    try {
      const list = (await api.searchProfiles(q)).filter(p => p.id !== state.user?.id);
      if (mine !== seq) return;
      box.innerHTML = list.length ? list.map(p => {
        const friend = isFriend(p.id);
        const sent = state.requests.some(r =>
          r.from_user === state.user?.id && r.to_user === p.id && r.status === 'pending');
        const label = friend ? '已是好友' : sent ? '已发送' : '添加';
        const disabled = friend || sent;
        return `<div class="pick-row">
          ${avatarHtml(p, 'avatar avatar-sm')}<span class="info"><b>${escapeHtml(p.display_name || uidShort(p.id))}</b>
          <small>@${escapeHtml(p.username || '')}</small></span>
          <button class="small-btn" data-send-req="${p.id}" ${disabled ? 'disabled' : ''}>${label}</button></div>`;
      }).join('') : '<div class="empty-hint">没有找到用户</div>';
      box.querySelectorAll('[data-send-req]').forEach(btn =>
        btn.addEventListener('click', () => sendRequest(btn)));
    } catch (err) {
      if (mine === seq) box.innerHTML = `<div class="empty-hint">${escapeHtml(err.message)}</div>`;
    }
  }

  function sendRequest(btn) {
    void sendFriendRequestTo(btn.dataset.sendReq, btn);
  }

  input.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => void runSearch(), 180);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); clearTimeout(timer); void runSearch(); }
  });
  requestAnimationFrame(() => input.focus());
}

let menuMsgId = null;
let memberMenuId = null;
let memberMenuLeaveTimer = null;
let memberSubHideTimer = null;

function openMsgMenu(id, x, y) {
  const msg = state.messages.find(m => m.id === id);
  if (!msg) return;
  menuMsgId = id;
  $('msgRecallBtn').classList.toggle('hide', msg.kind === 'system' || msg.user_id !== state.user?.id);
  const menu = $('msgMenu');
  menu.classList.remove('hide');
  const rect = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - rect.width - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - rect.height - 8))}px`;
}

function closeMsgMenu() {
  $('msgMenu').classList.add('hide');
  menuMsgId = null;
}

/* ========================= 群成员右键菜单 ========================= */
function closeMemberMenu() {
  clearTimeout(memberMenuLeaveTimer);
  clearTimeout(memberSubHideTimer);
  memberMenuLeaveTimer = null;
  memberSubHideTimer = null;
  $('memberMenu').classList.add('hide');
  $('memberMuteSub').classList.add('hide');
  memberMenuId = null;
}
// 鼠标移出菜单（含子菜单）后短延时关闭，留一点时间跨越主菜单和子菜单之间的间隙
function scheduleCloseMemberMenu() {
  clearTimeout(memberMenuLeaveTimer);
  memberMenuLeaveTimer = setTimeout(closeMemberMenu, 180);
}
function cancelMemberSubHide() {
  clearTimeout(memberSubHideTimer);
  memberSubHideTimer = null;
}
function scheduleHideMemberSub() {
  cancelMemberSubHide();
  memberSubHideTimer = setTimeout(() => {
    $('memberMuteSub').classList.add('hide');
    memberSubHideTimer = null;
  }, 140);
}

// 子菜单默认与「设置群内禁言」顶部对齐；靠近屏幕底部时整体上移，避免最后几项被裁掉
function positionMemberSubmenu() {
  const sub = $('memberMuteSub');
  const wrap = $('memberMuteWrap');
  if (!sub || !wrap || sub.classList.contains('hide')) return;
  sub.style.top = '-5px';
  const wrapRect = wrap.getBoundingClientRect();
  const subRect = sub.getBoundingClientRect();
  const overflow = wrapRect.top - 5 + subRect.height - (window.innerHeight - 8);
  let top = -5;
  if (overflow > 0) top -= overflow;
  // 上方也不能顶出视口
  const minTop = 8 - wrapRect.top;
  if (top < minTop) top = minTop;
  sub.style.top = `${Math.round(top)}px`;
}

function openMemberMenu(id, x, y) {
  clearTimeout(memberMenuLeaveTimer);
  cancelMemberSubHide();
  const room = state.rooms.find(r => r.id === state.activeRoomId);
  if (!room || (room.kind !== 'group' && room.kind !== 'lobby') || !id) return;
  const me = roomRole(room, state.user?.id);
  if (me !== 'owner' && me !== 'admin') return;
  const targetRole = roomRole(room, id);
  memberMenuId = id;
  // 设为管理员仅群主 + 普通成员；取消管理员仅群主 + 管理员
  $('memberAdminBtn').classList.toggle('hide', !(me === 'owner' && targetRole === 'member'));
  $('memberUnadminBtn').classList.toggle('hide', !(me === 'owner' && targetRole === 'admin'));
  $('memberKickBtn').classList.toggle('hide', room.kind === 'lobby' || !canKickMember(room, id));
  // 不能禁言自己 / 群主；管理员也不能禁言同级管理员
  const canMute = id !== state.user?.id && targetRole !== 'owner'
    && !(me === 'admin' && targetRole === 'admin');
  $('memberMuteWrap').classList.toggle('hide', !canMute);
  const mutedRaw = room.muted_until?.[id];
  const isMuted = !!mutedRaw && Date.parse(mutedRaw) > Date.now();
  $('memberUnmuteBtn').classList.toggle('hide', !isMuted);
  const sub = $('memberMuteSub');
  sub.classList.add('hide');
  sub.style.top = '-5px';
  const flip = x + 300 > window.innerWidth;
  sub.style.left = flip ? 'auto' : '100%';
  sub.style.right = flip ? '100%' : 'auto';
  sub.style.marginLeft = flip ? '0' : '4px';
  sub.style.marginRight = flip ? '4px' : '0';
  const menu = $('memberMenu');
  menu.classList.remove('hide');
  const rect = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - rect.width - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - rect.height - 8))}px`;
}

async function memberMenuAction(action, value) {
  const id = memberMenuId;
  const room = state.rooms.find(r => r.id === state.activeRoomId);
  if (!id || !room) return;
  closeMemberMenu();

  if (action === 'admin') {
    if (roomRole(room, state.user?.id) !== 'owner') { toast('只有群主可以设置管理员', 'err'); return; }
    const admins = [...(room.admins || [])];
    if (!admins.includes(id)) admins.push(id);
    const before = room;
    updateRoomLocal(room.id, { admins });
    toast('已设为管理员', 'ok');
    try {
      const updated = await api.updateRoom(room.id, { admins });
      state.rooms = state.rooms.map(r => r.id === room.id ? updated : r);
      refreshAfterMemberChange();
    } catch (err) { restoreRoomLocal(before); toast('操作失败：' + err.message, 'err'); }
    return;
  }

  if (action === 'unadmin') {
    if (roomRole(room, state.user?.id) !== 'owner') { toast('只有群主可以取消管理员', 'err'); return; }
    const admins = (room.admins || []).filter(a => a !== id);
    const before = room;
    updateRoomLocal(room.id, { admins });
    toast('已取消管理员', 'ok');
    try {
      const updated = await api.updateRoom(room.id, { admins });
      state.rooms = state.rooms.map(r => r.id === room.id ? updated : r);
      refreshAfterMemberChange();
    } catch (err) { restoreRoomLocal(before); toast('操作失败：' + err.message, 'err'); }
    return;
  }

  if (action === 'kick') {
    if (!canKickMember(room, id)) { toast('你没有权限踢出该成员', 'err'); return; }
    const before = room;
    const titles = { ...(room.member_titles || {}) };
    const mutes = { ...(room.muted_until || {}) };
    delete titles[id]; delete mutes[id];
    updateRoomLocal(room.id, {
      members: (room.members || []).filter(m => m !== id),
      admins: (room.admins || []).filter(a => a !== id),
      member_titles: titles,
      muted_until: mutes
    });
    toast('已移出群聊', 'ok');
    try {
      const res = await api.groupMemberAction(state.user.id, room.id, 'kick', id);
      state.rooms = state.rooms.map(r => r.id === room.id ? {
        ...r, members: res.members, admins: res.admins,
        member_titles: res.memberTitles || r.member_titles,
        muted_until: res.mutedUntil || r.muted_until
      } : r);
      refreshAfterMemberChange();
    } catch (err) { restoreRoomLocal(before); toast('操作失败：' + err.message, 'err'); }
    return;
  }

  if (action === 'title') {
    const current = room.member_titles?.[id] || '';
    openModal('设置群头衔', `<label class="field"><span>群头衔（最多 16 字，留空取消）</span>
      <input type="text" id="memberTitleInput" maxlength="16" placeholder="输入群头衔" value="${escapeHtml(current)}"></label>`, [
      { label: '取消' },
      { label: '确定', kind: 'primary', handler: async () => {
        const title = ($('memberTitleInput').value || '').trim();
        const before = room;
        const titles = { ...(room.member_titles || {}) };
        if (title) titles[id] = title; else delete titles[id];
        updateRoomLocal(room.id, { member_titles: titles });
        closeMask('modalMask');
        toast(title ? '群头衔已设置' : '已取消群头衔', 'ok');
        try {
          const res = await api.groupMemberAction(state.user.id, room.id, 'set_title', id, title);
          state.rooms = state.rooms.map(r => r.id === room.id
            ? { ...r, member_titles: res.memberTitles || r.member_titles } : r);
          refreshAfterMemberChange();
        } catch (err) { restoreRoomLocal(before); toast('操作失败：' + err.message, 'err'); }
      } }
    ]);
    return;
  }

  if (action === 'mute') {
    let minutes = Number(value);
    if (value === 'custom') {
      openModal('自定义禁言时长', `<label class="field"><span>禁言时长（分钟）</span>
        <input type="number" id="muteMinutesInput" min="1" max="10080" step="1" placeholder="1 - 10080"></label>`, [
        { label: '取消' },
        { label: '禁言', kind: 'primary', handler: async () => {
          const n = Number(($('muteMinutesInput').value || '').trim());
          if (!Number.isFinite(n) || n < 1 || n > 10080) { toast('请输入 1 - 10080 之间的分钟数', 'err'); return; }
          await applyMute(room, id, n);
        } }
      ]);
      return;
    }
    await applyMute(room, id, minutes);
  }
}

async function applyMute(room, id, minutes) {
  if (id === state.user?.id) { toast('不能禁言自己', 'err'); return; }
  const unmute = Number(minutes) <= 0;
  const until = unmute ? '' : new Date(Date.now() + Number(minutes) * 60 * 1000).toISOString();
  const before = room;
  const mutes = { ...(room.muted_until || {}) };
  if (unmute) delete mutes[id]; else mutes[id] = until;
  updateRoomLocal(room.id, { muted_until: mutes });
  closeMask('modalMask');
  toast(unmute ? '已解除禁言' : '已禁言', 'ok');
  try {
    const res = await api.groupMemberAction(state.user.id, room.id, 'mute', id, until);
    state.rooms = state.rooms.map(r => r.id === room.id
      ? { ...r, muted_until: res.mutedUntil || r.muted_until } : r);
    refreshAfterMemberChange();
  } catch (err) { restoreRoomLocal(before); toast('操作失败：' + err.message, 'err'); }
}

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); }
  catch (_) {
    const box = document.createElement('textarea');
    box.value = text;
    document.body.appendChild(box);
    box.select();
    document.execCommand('copy');
    box.remove();
  }
}

function getDownloadDir() {
  try { return localStorage.getItem('kce_download_dir') || ''; } catch (_) { return ''; }
}
function setDownloadDir(dir) {
  try {
    if (dir) localStorage.setItem('kce_download_dir', dir);
    else localStorage.removeItem('kce_download_dir');
  } catch (_) {}
  $('downloadDir').value = getDownloadDir();
}
function initWindowControls() {
  const desktop = window.kceDesktop;
  const controls = $('winControls');
  if (!controls) return;
  // 仅在 Electron 桌面端显示自绘窗口按钮
  if (!desktop?.isElectron) return;
  controls.classList.remove('hide');
  $('winMin').addEventListener('click', () => void desktop.winMin());
  $('winMax').addEventListener('click', () => void desktop.winMax());
  $('winClose').addEventListener('click', () => void desktop.winClose());
  // IPC 窗口拖动：拖动标题栏空白处（排除按钮与输入框）
  let dragging = false, lastX = 0, lastY = 0;
  const titlebar = document.querySelector('.titlebar');
  if (!titlebar) return;
  titlebar.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || e.target.closest('button, .win-controls')) return;
    dragging = true; lastX = e.screenX; lastY = e.screenY;
  });
  window.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    const dx = e.screenX - lastX, dy = e.screenY - lastY;
    lastX = e.screenX; lastY = e.screenY;
    if (dx || dy) desktop.winDrag?.(dx, dy);
  });
  window.addEventListener('mouseup', () => { dragging = false; });
}

function initDownloadDirUI() {
  const input = $('downloadDir');
  if (!input) return;
  const desktop = window.kceDesktop;
  input.value = getDownloadDir();
  input.placeholder = desktop?.isElectron
    ? (getDownloadDir() ? '' : '默认：系统下载文件夹')
    : '浏览器模式：由浏览器决定保存位置';

  $('pickDownloadDirBtn').addEventListener('click', async () => {
    if (desktop?.isElectron) {
      const dir = await desktop.pickDownloadDir();
      if (dir) { setDownloadDir(dir); toast('下载目录已设置', 'ok'); }
    } else {
      toast('网页版由浏览器决定保存位置；使用桌面客户端可自定义目录', 'err');
    }
  });
  $('openDownloadDirBtn').addEventListener('click', async () => {
    const dir = getDownloadDir();
    if (desktop?.isElectron) {
      const ok = await desktop.openDownloadDir(dir);
      if (!ok) toast('目录不存在，请重新选择', 'err');
    } else {
      toast('桌面客户端支持打开下载目录', 'err');
    }
  });
  $('resetDownloadDirBtn').addEventListener('click', () => {
    setDownloadDir('');
    toast('已恢复默认下载目录', 'ok');
  });
}

// ---------- 版本检查 / 更新 ----------
const UPDATE_URL = 'https://kc.site.je/kce/version.json';
// 备用源：kc.site.je 启用了 JS 反爬验证，非浏览器请求会拿到 HTML；此处由 Supabase 静态对象提供纯 JSON
const UPDATE_FALLBACK_URL = 'https://fwiabmpensyucfdsajok.supabase.co/storage/v1/object/public/chat-images/kce-version.txt';
let remoteUpdate = null;

function compareVersions(a, b) {
  const parts = (v) => String(v || '').replace(/^v/i, '').split(/[.-]/).map(n => parseInt(n, 10) || 0);
  const pa = parts(a), pb = parts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  return 0;
}

async function initUpdateUI() {
  const applyVersion = (v) => {
    state.appVersion = v || APP_VERSION;
    $('appVersion').textContent = 'v' + state.appVersion;
  };
  applyVersion(APP_VERSION);
  // 唯一版本号来源：随应用发布的 version.json，避免多处硬编码
  try {
    const res = await fetch('version.json', { cache: 'no-store' });
    if (res.ok) {
      const info = await res.json();
      if (info?.version) applyVersion(String(info.version));
    }
  } catch (_) { /* 读取失败时保留兜底版本 */ }
}

function showUpdateResult(kind, html) {
  const box = $('updateResult');
  box.className = 'update-result' + (kind ? ' ' + kind : '');
  box.innerHTML = html;
  box.classList.remove('hide');
}

async function fetchUpdateInfo(url) {
  const desktop = window.kceDesktop;
  // 主源可能被服务商的反爬验证页拦截（返回 HTML），失败时自动切到备用源
  const sources = [url, UPDATE_FALLBACK_URL].filter(Boolean);
  let lastErr = null;
  for (const source of sources) {
    // 加时间戳避免 CDN 缓存旧清单
    const target = source + (source.includes('?') ? '&' : '?') + '_t=' + Date.now();
    try {
      let text;
      if (desktop?.isElectron && desktop.fetchUpdate) {
        // 桌面端走主进程请求，避免静态托管未配置 CORS 时无法检查
        const res = await desktop.fetchUpdate(target);
        if (!res?.ok) throw new Error(res?.error || '请求更新源失败');
        text = res.text;
      } else {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 12000);
        try {
          const res = await fetch(target, { cache: 'no-store', signal: ctrl.signal });
          if (!res.ok) throw new Error('HTTP ' + res.status);
          text = await res.text();
        } finally { clearTimeout(timer); }
      }
      const raw = String(text || '').trim();
      if (!raw.startsWith('{') && !raw.startsWith('[')) {
        throw new Error('更新源返回了非 JSON 内容（可能是反爬验证页）');
      }
      const info = JSON.parse(raw);
      if (!info?.version) throw new Error('更新源缺少 version 字段');
      return info;
    } catch (err) {
      lastErr = err;
      console.warn('更新源读取失败，尝试备用源', target, err);
    }
  }
  throw new Error('检查失败：' + (lastErr?.message || '所有更新源均不可用'));
}

async function checkUpdate() {
  const url = UPDATE_URL;
  const btn = $('checkUpdateBtn');
  const oldText = btn.textContent;
  btn.disabled = true;
  btn.textContent = '检查中…';
  showUpdateResult('', '正在检查版本…');
  try {
    const info = await fetchUpdateInfo(url);
    if (!info?.version) throw new Error('更新源格式不正确，缺少 version 字段');
    const cmp = compareVersions(info.version, state.appVersion);
    if (cmp <= 0) {
      remoteUpdate = null;
      showUpdateResult('ok', `<div class="update-result-head">已是最新版本 v${escapeHtml(state.appVersion)}</div>
        <div class="update-changelog">更新源版本：v${escapeHtml(info.version)}</div>`);
      toast('已是最新版本', 'ok');
      return;
    }
    remoteUpdate = {
      version: String(info.version),
      downloadUrl: String(info.downloadUrl || ''),
      changelog: String(info.changelog || '')
    };
    const fileName = `KCE-Chat-Setup-${remoteUpdate.version}.exe`;
    showUpdateResult('new', `<div class="update-result-head">发现新版本 v${escapeHtml(remoteUpdate.version)}</div>
      ${remoteUpdate.changelog ? `<div class="update-changelog">${escapeHtml(remoteUpdate.changelog)}</div>` : ''}
      ${remoteUpdate.downloadUrl
        ? `<button class="primary-btn update-download-btn" id="downloadUpdateBtn" type="button">下载更新</button>`
        : '<div class="update-changelog">该更新源未提供下载地址。</div>'}`);
    const dl = $('downloadUpdateBtn');
    if (dl) dl.addEventListener('click', () => {
      // 桌面端直接下载到指定目录；浏览器端交给浏览器下载，避免跨域 CORS 限制
      if (window.kceDesktop?.isElectron) void downloadFile(remoteUpdate.downloadUrl, fileName);
      else window.open(remoteUpdate.downloadUrl, '_blank', 'noopener');
    });
    toast('发现新版本 v' + remoteUpdate.version, 'ok');
  } catch (err) {
    remoteUpdate = null;
    showUpdateResult('err', `检查失败：${escapeHtml(err?.message || '未知错误')}`);
    toast('检查更新失败', 'err');
  } finally {
    btn.disabled = false;
    btn.textContent = oldText;
  }
}

/* ===== 下载冷却：成功后同一文件 30 秒内不能再下载 ===== */
const DOWNLOAD_COOLDOWN_KEY = 'kce_download_cooldown';
const DOWNLOAD_COOLDOWN_MS = 30 * 1000;

function readDownloadCooldowns() {
  try {
    const raw = JSON.parse(localStorage.getItem(DOWNLOAD_COOLDOWN_KEY) || '{}');
    return raw && typeof raw === 'object' ? raw : {};
  } catch (_) { return {}; }
}

function downloadCooldownLeft(url) {
  if (!url) return 0;
  const until = Number(readDownloadCooldowns()[url] || 0);
  if (!until) return 0;
  const left = Math.ceil((until - Date.now()) / 1000);
  if (left <= 0) {
    const map = readDownloadCooldowns();
    delete map[url];
    try { localStorage.setItem(DOWNLOAD_COOLDOWN_KEY, JSON.stringify(map)); } catch (_) {}
    return 0;
  }
  return left;
}

function startDownloadCooldown(url) {
  if (!url) return;
  const map = readDownloadCooldowns();
  map[url] = Date.now() + DOWNLOAD_COOLDOWN_MS;
  // 顺手清掉已过期的，避免 localStorage 无限膨胀
  Object.keys(map).forEach(k => { if (Number(map[k]) <= Date.now()) delete map[k]; });
  try { localStorage.setItem(DOWNLOAD_COOLDOWN_KEY, JSON.stringify(map)); } catch (_) {}
  updateDownloadButtons();
}

// 刷新消息列表后重新应用冷却态；每秒更新倒计时
function updateDownloadButtons() {
  document.querySelectorAll('.file-download[data-url]').forEach(btn => {
    const left = downloadCooldownLeft(btn.dataset.url);
    const cooling = left > 0;
    btn.classList.toggle('cooling', cooling);
    btn.disabled = cooling;
    btn.title = cooling ? `冷却中，${left} 秒后可再次下载` : '下载文件到本地';
    let label = btn.querySelector('.cooldown-num');
    if (cooling) {
      if (!label) {
        label = el('span', 'cooldown-num');
        btn.appendChild(label);
      }
      label.textContent = String(left);
    } else if (label) label.remove();
  });
}

async function downloadFile(url, name) {
  const left = downloadCooldownLeft(url);
  if (left > 0) { toast(`这个文件还需 ${left} 秒才能再次下载`, 'err'); return; }
  // 与动态附件共用同一个可显示进度、可停止的下载任务
  const ok = await startFeedDownload({ url, name: name || 'download', size: 0 });
  if (ok) startDownloadCooldown(url);
}

/* ========================= 图片查看器 ========================= */
const viewer = { scale: 1, x: 0, y: 0, dragging: false, sx: 0, sy: 0 };

function applyViewerTransform() {
  const img = $('viewerImage');
  img.style.transform = `translate(${viewer.x}px, ${viewer.y}px) scale(${viewer.scale})`;
  $('viewerZoom').textContent = `${Math.round(viewer.scale * 100)}%`;
}

function openImageViewer(src) {
  if (!src) return;
  viewer.scale = 1; viewer.x = 0; viewer.y = 0; viewer.dragging = false;
  const img = $('viewerImage');
  img.classList.remove('dragging');
  img.style.transform = '';
  img.src = src;
  applyViewerTransform();
  $('imageViewer').classList.remove('hide');
  document.body.style.overflow = 'hidden';
}

function closeImageViewer() {
  if ($('imageViewer').classList.contains('hide')) return;
  $('imageViewer').classList.add('hide');
  document.body.style.overflow = '';
  $('viewerImage').removeAttribute('src');
}

function zoomViewer(delta) {
  const prev = viewer.scale;
  const next = Math.min(8, Math.max(0.1, Math.round((prev + delta) * 100) / 100));
  if (next === prev) return;
  // 始终围绕图片中心缩放，不改平移量；避免鼠标停在边缘时图片被推着跑
  viewer.scale = next;
  applyViewerTransform();
}

function dragHasFiles(e) {
  return Array.from(e.dataTransfer?.types || []).includes('Files');
}

/* ========================= 事件绑定 ========================= */
function bindEvents() {
  // 文本框默认只读，点击聚焦后才允许输入（含登录/注册页）
  document.querySelectorAll('input[type="text"], input[type="password"], textarea').forEach((el) => {
    el.dataset.clickToType = '1';
    el.readOnly = true;
  });
  document.addEventListener('focusin', (e) => {
    if (e.target?.dataset?.clickToType === '1') e.target.readOnly = false;
  });
  document.addEventListener('focusout', (e) => {
    if (e.target?.dataset?.clickToType === '1') e.target.readOnly = true;
  });

  document.querySelectorAll('[data-close]').forEach(b => b.addEventListener('click', () => closeMask('' + b.dataset.close)));
  document.querySelectorAll('.modal-mask').forEach(m => m.addEventListener('click', (e) => { if (e.target === m) m.classList.add('hide'); }));

  $('logoutBtn').addEventListener('click', async () => {
    await api.signOut();
    closeMask('modalMask');
    closeMask('authMask');
    switchView('chat');
    signedOut();
    location.href = 'login.html';
  });
  document.querySelectorAll('[data-auth-tab]').forEach(b =>
    b.addEventListener('click', () => setAuthTab(b.dataset.authTab)));
  $('authForm').addEventListener('submit', (e) => { e.preventDefault(); void doAuth(); });
  $('authAvatarFile').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      toast('头像上传中…');
      const url = await api.uploadAvatar(file);
      state.pendingAvatarUrl = url;
      const preview = $('authAvatarPreview');
      preview.src = url; preview.hidden = false;
      toast('头像已就绪，提交后生效', 'ok');
    } catch (err) { toast('头像上传失败：' + err.message, 'err'); }
  });

  document.querySelectorAll('[data-shop-tab]').forEach(btn => btn.addEventListener('click', () => {
    shopTab = btn.dataset.shopTab;
    renderShop();
  }));

  document.querySelectorAll('[data-settings-tab]').forEach(btn => btn.addEventListener('click', () => {
    const tab = btn.dataset.settingsTab;
    document.querySelectorAll('[data-settings-tab]').forEach(b => b.classList.toggle('active', b === btn));
    $('settingsPanelProfile').classList.toggle('hide', tab !== 'profile');
    $('settingsPanelSecurity').classList.toggle('hide', tab !== 'security');
    $('settingsPanelAppearance').classList.toggle('hide', tab !== 'appearance');
    $('settingsPanelGeneral').classList.toggle('hide', tab !== 'general');
    $('settingsPanelAbout').classList.toggle('hide', tab !== 'about');
    $('settingsPanelOther').classList.toggle('hide', !['report', 'appeal'].includes(tab));
    if (tab === 'appearance') renderAppearance();
    if (tab === 'profile') renderHomeSettings();
    const titles = {
      profile: ['我的资料', '别人在名片和个人主页上看到的内容。'],
      security: ['账号与安全', '管理你的登录密码。'],
      appearance: ['外观', '主题与显示设置。'],
      general: ['通用', '常用设置。'],
      report: ['举报记录', '暂无举报记录。'],
      appeal: ['处罚与申诉', '暂无处罚记录。'],
      about: ['关于与更新', 'KCE Chat 2.0 · 实时聊天客户端']
    };
    const [title, sub] = titles[tab] || ['设置', ''];
    $('settingsTitle').textContent = title;
    $('settingsSubtitle').textContent = sub;
    $('settingsOtherTitle').textContent = title;
    $('settingsOtherText').textContent = sub;
  }));

  $('checkUpdateBtn').addEventListener('click', () => void checkUpdate());
  $('ledgerRefreshBtn').addEventListener('click', () => void openLedger(true));
  $('feedComposeBtn').addEventListener('click', openPostComposer);
  $('feedRefreshBtn').addEventListener('click', () => void openFeed(true));
  $('botCreateBtn').addEventListener('click', openCreateBot);
  $('botDocsBtn').addEventListener('click', () => openBotDocs());
  $('botList').addEventListener('click', (e) => {
    const copy = e.target.closest('[data-bot-copy]');
    if (copy) {
      const bot = state.bots.find(b => b.id === copy.dataset.botCopy);
      if (bot?.token) {
        void navigator.clipboard.writeText(bot.token).then(() => toast('令牌已复制', 'ok'))
          .catch(() => toast('复制失败，请手动选择令牌', 'err'));
      }
      return;
    }
    const docs = e.target.closest('[data-bot-docs]');
    if (docs) {
      const bot = state.bots.find(b => b.id === docs.dataset.botDocs);
      openBotDocs(bot || null);
      return;
    }
    const del = e.target.closest('[data-bot-del]');
    if (del) {
      const bot = state.bots.find(b => b.id === del.dataset.botDel);
      openModal('删除机器人', `确定删除「${escapeHtml(bot?.name || '机器人')}」吗？删除后它的令牌会立即失效。`, [
        { label: '取消' },
        { label: '删除', kind: 'danger', handler: async () => {
          try {
            const res = await api.deleteBot(state.user.id, del.dataset.botDel);
            if (!res?.ok) { toast(res?.error || '删除失败', 'err'); return; }
            closeMask('modalMask');
            removeBotFromLocalRooms(del.dataset.botDel);
            botsLoaded = false;
            await openBots(true);
            toast('机器人已删除，并已从所有群聊移除', 'ok');
          } catch (err) { toast('删除失败：' + err.message, 'err'); }
        } }
      ]);
    }
  });
  $('feedList').addEventListener('click', (e) => {
    const img = e.target.closest('.feed-images img');
    if (img) { openImageViewer(img.src); return; }
    const edit = e.target.closest('[data-feed-edit]');
    if (edit) {
      const post = state.feedPosts.find(p => p.id === edit.dataset.feedEdit);
      if (post) openPostComposer(post);
      return;
    }
    const del = e.target.closest('[data-feed-del]');
    if (del) {
      const id = del.dataset.feedDel;
      openModal('删除动态', '删除后无法恢复，确定删除这条动态吗？', [
        { label: '取消' },
        { label: '删除', kind: 'danger', handler: () => deleteFeedPost(id) }
      ]);
      return;
    }
    const dl = e.target.closest('[data-feed-download]');
    if (dl) {
      const [postId, idx] = dl.dataset.feedDownload.split(':');
      const post = state.feedPosts.find(p => p.id === postId);
      const file = post?.files?.[Number(idx)];
      if (file) void startFeedDownload(file);
    }
  });
  // 动态/个人主页共用：头像资料卡、点赞、评论、回复、删除评论
  document.addEventListener('click', (e) => {
    const avatar = e.target.closest('.feed-head .avatar, .feed-comment .avatar');
    if (avatar) {
      const comment = avatar.closest('[data-comment-id]');
      if (comment) { void openProfileCard(comment.dataset.userId); return; }
      const post = avatar.closest('[data-feed-post]');
      if (post) { void openProfileCard(post.dataset.userId); return; }
    }
    const likePost = e.target.closest('[data-like-post]');
    if (likePost) { void togglePostLike(likePost.dataset.likePost); return; }
    const commentToggle = e.target.closest('[data-comment-post]');
    if (commentToggle) { void togglePostComments(commentToggle.dataset.commentPost); return; }
    const likeComment = e.target.closest('[data-like-comment]');
    if (likeComment) { void toggleCommentLike(likeComment.dataset.likeComment, likeComment.dataset.postId); return; }
    const deleteComment = e.target.closest('[data-delete-comment]');
    if (deleteComment) {
      deletePostComment(deleteComment.dataset.deleteComment, deleteComment.dataset.postId);
      return;
    }
    const replyComment = e.target.closest('[data-reply-comment]');
    if (replyComment) {
      setCommentReply(replyComment.dataset.postId, replyComment.dataset.replyComment, replyComment.dataset.replyName);
      return;
    }
    const cancelReply = e.target.closest('[data-cancel-reply]');
    if (cancelReply) {
      state.postReplyTo.delete(cancelReply.dataset.cancelReply);
      refreshPostCommentsSection(cancelReply.dataset.cancelReply);
    }
  });
  document.addEventListener('submit', (e) => {
    const form = e.target.closest('[data-comment-form]');
    if (!form) return;
    e.preventDefault();
    const input = form.querySelector('input[name="comment"]');
    void submitPostComment(form.dataset.commentForm, input);
  });
  $('downloadCancelBtn').addEventListener('click', () => {
    if (!feedDownload.active) return;
    feedDownload.stopped = true;
    const id = feedDownload.id;
    hideDownloadBar();
    toast('已中断下载');
    if (window.kceDesktop?.cancelDownload) {
      void window.kceDesktop.cancelDownload(id).catch(() => {});
    } else {
      feedDownload.stop?.();
    }
  });
  bindFeedDownloadProgress();

  $('changeAvatarBtn').addEventListener('click', () => $('settingAvatarFile').click());
  $('profileBgBtn').addEventListener('click', () => $('settingBgFile').click());
  $('removeBgBtn').addEventListener('click', async () => {
    localStorage.removeItem('kce_profile_bg');
    applyProfileBackground();
    try {
      if (state.user) {
        const profile = await api.updateProfileHome(state.user.id, { cover_url: '' });
        applySavedProfile(profile);
      }
      toast('主页背景已移除', 'ok');
    } catch (err) { toast('移除失败：' + err.message, 'err'); }
  });
  $('settingBgFile').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!file.type.startsWith('image/')) { toast('请选择图片', 'err'); return; }
    if (file.size > 5 * 1024 * 1024) { toast('图片不能超过 5MB', 'err'); return; }
    // 本地设置页也用这张图做预览背景
    const reader = new FileReader();
    reader.onload = () => {
      localStorage.setItem('kce_profile_bg', String(reader.result));
      applyProfileBackground();
    };
    reader.readAsDataURL(file);
    // 上传到主页封面，别人打开你的个人主页也能看到
    if (state.user) {
      try {
        const url = await api.uploadAvatar(file, state.user.id);
        const profile = await api.updateProfileHome(state.user.id, { cover_url: url });
        applySavedProfile(profile);
        toast('主页背景已更新', 'ok');
      } catch (err) { toast('主页背景上传失败：' + err.message, 'err'); }
    }
    e.target.value = '';
  });

  $('themeBtn').addEventListener('click', () => {
    // 顶栏快捷切换：浅色 ↔ 深色
    setTheme(getThemePref() === 'dark' ? 'light' : 'dark');
  });
  document.querySelectorAll('[data-theme-mode]').forEach(card => {
    card.addEventListener('click', () => {
      setTheme(card.dataset.themeMode);
      toast(card.dataset.themeMode === 'dark' ? '已切换到深色' : '已切换到浅色', 'ok');
      // 主题变了，背景作用域可能变化，刷新外观面板
      if ($('settingsPanelAppearance') && !$('settingsPanelAppearance').classList.contains('hide')) renderAppearance();
    });
  });

  // —— 聊天背景交互 ——
  $('chatBgGrid').addEventListener('click', (e) => {
    // 删除自定义图片（阻止冒泡，避免同时触发选中）
    const del = e.target.closest('[data-del]');
    if (del) { e.stopPropagation(); deleteCustomChatBg(del.dataset.del); return; }
    const card = e.target.closest('[data-bg]');
    if (!card) return;
    setChatBg(card.dataset.bg);
  });
  $('chatBgGrid').addEventListener('change', (e) => {
    if (e.target.id !== 'chatBgFile') return;
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (!file.type.startsWith('image/')) { toast('请选择图片', 'err'); return; }
    if (file.size > 3 * 1024 * 1024) { toast('背景图片不能超过 3MB', 'err'); return; }
    const reader = new FileReader();
    reader.onload = () => {
      const data = String(reader.result);
      const list = readChatBgCustom();
      const item = { id: 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), data, at: Date.now() };
      list.push(item);
      if (!writeChatBgCustom(list)) return;
      setChatBg(`custom:${item.id}`);
      toast('背景图片已添加', 'ok');
    };
    reader.readAsDataURL(file);
  });
  $('resetChatBgBtn').addEventListener('click', () => {
    localStorage.removeItem(CHAT_BG_LIGHT_KEY);
    localStorage.removeItem(CHAT_BG_DARK_KEY);
    applyChatBackground();
    renderChatBgGrid();
    toast('聊天背景已恢复默认', 'ok');
  });
  $('bgSplitToggle').addEventListener('change', (e) => {
    localStorage.setItem(CHAT_BG_SPLIT_KEY, e.target.checked ? '1' : '0');
    // 关闭分开设置时，让两种模式统一用当前生效的背景
    if (!e.target.checked) {
      const cur = localStorage.getItem(chatBgKeyForMode(resolveTheme(getThemePref()))) || '';
      if (cur) { localStorage.setItem(CHAT_BG_LIGHT_KEY, cur); localStorage.setItem(CHAT_BG_DARK_KEY, cur); }
    }
    renderAppearance();
  });
  $('messageSoundToggle').addEventListener('change', (e) => {
    localStorage.setItem(MESSAGE_SOUND_KEY, e.target.checked ? '1' : '0');
    toast(e.target.checked ? '新消息提示音已开启' : '新消息提示音已关闭', 'ok');
    if (e.target.checked) playMessageSound(); // 开启时试听一次
  });
  $('previewSoundBtn').addEventListener('click', () => playMessageSound(true));

  document.querySelectorAll('.rail-btn[data-view]').forEach(b => b.addEventListener('click', () => switchView(b.dataset.view)));

  $('roomSearch').addEventListener('input', (e) => { state.roomSearch = e.target.value.trim(); renderRooms(); });
  $('newChatBtn').addEventListener('click', (e) => { e.stopPropagation(); $('newChatMenu').classList.toggle('hide'); });
  $('newChatMenu').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    $('newChatMenu').classList.add('hide');
    if (!state.user) { openAuth(); return; }
    if (btn.dataset.act === 'group') openCreateGroup();
    if (btn.dataset.act === 'friend') openAddFriend();
    if (btn.dataset.act === 'dm') openPickDm();
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.search-row')) $('newChatMenu').classList.add('hide');
    if (!e.target.closest('.composer-tools')) {
      $('emojiPanel').classList.add('hide');
      $('mentionPanel').classList.add('hide');
    }
    if (!e.target.closest('#msgMenu')) closeMsgMenu();
    if (!e.target.closest('#memberMenu')) closeMemberMenu();
  });

  // 群成员头像右键菜单（侧边成员栏 + 管理弹窗列表）
  const onMemberContext = (e) => {
    const row = e.target.closest('[data-member-id]');
    if (!row) return;
    const room = state.rooms.find(r => r.id === state.activeRoomId);
    if (!room || room.kind !== 'group') return;
    const me = roomRole(room, state.user?.id);
    if (me !== 'owner' && me !== 'admin') return;
    e.preventDefault();
    openMemberMenu(row.dataset.memberId, e.clientX, e.clientY);
  };
  $('memberList').addEventListener('contextmenu', onMemberContext);
  $('modalBody').addEventListener('contextmenu', onMemberContext);

  // 个人名片：点击头像/昵称打开，点遮罩、关闭按钮或 Esc 关闭
  $('profileCardMask').addEventListener('click', (e) => {
    if (e.target === $('profileCardMask')) closeProfileCard();
  });
  $('profileCard').addEventListener('click', (e) => {
    if (e.target.closest('[data-profile-close]')) { closeProfileCard(); return; }
    const page = e.target.closest('[data-profile-page]');
    if (page) { closeProfileCard(); void openProfilePage(page.dataset.profilePage); return; }
    const dm = e.target.closest('[data-profile-dm]');
    if (dm) { closeProfileCard(); void openDm(dm.dataset.profileDm); return; }
    const add = e.target.closest('[data-profile-add]');
    if (add) { closeProfileCard(); void sendFriendRequestTo(add.dataset.profileAdd); return; }
    if (e.target.closest('[data-profile-edit]')) {
      closeProfileCard();
      switchView('settings');
      document.querySelector('[data-settings-tab="profile"]')?.click();
    }
  });
  $('profilePageBack').addEventListener('click', closeProfilePage);
  $('profilePageActions').addEventListener('click', (e) => {
    if (e.target.closest('#profilePageDm')) {
      const id = profilePageId;
      closeProfilePage();
      if (id) void openDm(id);
    } else if (e.target.closest('#profilePageAdd')) {
      const id = profilePageId;
      closeProfilePage();
      if (id) void sendFriendRequestTo(id);
    } else if (e.target.closest('#profilePageEdit')) {
      closeProfilePage();
      switchView('settings');
      document.querySelector('[data-settings-tab="profile"]')?.click();
    }
  });
  $('profilePageBody').addEventListener('click', (e) => {
    const img = e.target.closest('.feed-images img');
    if (img) { openImageViewer(img.src); return; }
    const dl = e.target.closest('[data-feed-download]');
    if (dl) {
      const [postId, idx] = dl.dataset.feedDownload.split(':');
      const post = profilePosts.find(p => p.id === postId);
      const file = post?.files?.[Number(idx)];
      if (file) void startFeedDownload(file);
    }
  });
  $('messages').addEventListener('click', (e) => {
    const avatar = e.target.closest('.avatar, .avatar-framed');
    if (!avatar) return;
    const row = avatar.closest('.chat-msg');
    if (!row) return;
    const msg = state.messages.find(m => m.id === row.dataset.id);
    if (msg) void openProfileCard(msg.user_id);
  });
  $('memberList').addEventListener('click', (e) => {
    const row = e.target.closest('[data-member-id]');
    if (row) void openProfileCard(row.dataset.memberId);
  });
  $('friendList').addEventListener('click', (e) => {
    if (e.target.closest('[data-chat-peer], [data-remove-friend]')) return;
    const row = e.target.closest('[data-user-id]');
    if (row) void openProfileCard(row.dataset.userId);
  });
  $('requestList').addEventListener('click', (e) => {
    if (e.target.closest('[data-accept], [data-reject]')) return;
    const row = e.target.closest('[data-user-id]');
    if (row) void openProfileCard(row.dataset.userId);
  });
  $('sidebar').addEventListener('click', (e) => {
    if (e.target.closest('#signinBtn')) return;
    if (state.user && e.target.closest('#meAvatar, #meName, .me-card')) void openProfileCard(state.user.id);
  });
  $('memberMenu').addEventListener('click', async (e) => {
    const muteBtn = e.target.closest('[data-mute-min]');
    if (muteBtn) {
      if (memberMenuId) await memberMenuAction('mute', muteBtn.dataset.muteMin);
      return;
    }
    const btn = e.target.closest('[data-member-act]');
    if (!btn || !memberMenuId) return;
    const act = btn.dataset.memberAct;
    if (act === 'mute') {
      cancelMemberSubHide();
      $('memberMuteSub').classList.remove('hide');
      return;
    }
    await memberMenuAction(act);
  });
  const memberMenuBox = $('memberMenu');
  const muteWrap = memberMenuBox.querySelector('.menu-sub-wrap');
  memberMenuBox.addEventListener('mouseenter', () => {
    clearTimeout(memberMenuLeaveTimer);
    if (!muteWrap.matches(':hover')) scheduleHideMemberSub();
  });
  memberMenuBox.addEventListener('mouseleave', scheduleCloseMemberMenu);
  muteWrap.addEventListener('mouseenter', () => {
    cancelMemberSubHide();
    if (memberMenuId) {
      $('memberMuteSub').classList.remove('hide');
      positionMemberSubmenu();
    }
  });
  muteWrap.addEventListener('mouseleave', scheduleHideMemberSub);
  // 鼠标在菜单内部移动时取消关闭定时器：从子菜单移回主菜单不会触发父级 mouseenter，
  // 必须在这里兜底，否则子菜单 mouseleave 设下的关闭定时器会把主菜单一起关掉
  memberMenuBox.addEventListener('mousemove', (e) => {
    clearTimeout(memberMenuLeaveTimer);
    if (e.target.closest('button') && !e.target.closest('#memberMuteWrap, #memberMuteSub')) {
      cancelMemberSubHide();
      $('memberMuteSub').classList.add('hide');
    }
  });
  $('memberMuteSub').addEventListener('mouseenter', () => {
    clearTimeout(memberMenuLeaveTimer);
    cancelMemberSubHide();
  });
  $('memberMuteSub').addEventListener('mouseleave', scheduleHideMemberSub);

  $('messages').addEventListener('contextmenu', (e) => {
    const row = e.target.closest('.chat-msg');
    if (!row) return;
    e.preventDefault();
    // 右键聊天里的头像：打开群成员菜单；右键其它区域仍是消息菜单
    if (e.target.closest('.avatar, .avatar-framed')) {
      const msg = state.messages.find(m => m.id === row.dataset.id);
      const room = state.rooms.find(r => r.id === state.activeRoomId);
      if (msg && room?.kind === 'group') {
        const me = roomRole(room, state.user?.id);
        if (me === 'owner' || me === 'admin') {
          openMemberMenu(msg.user_id, e.clientX, e.clientY);
          return;
        }
      }
    }
    openMsgMenu(row.dataset.id, e.clientX, e.clientY);
  });
  $('messages').addEventListener('scroll', closeMsgMenu);
  $('messages').addEventListener('keydown', (e) => {
    const rp = e.target.closest?.('.redpacket-card');
    if (rp && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      void openRedpacket(rp.dataset.packet, rp.dataset.msg);
    }
  });
  $('quoteClose').addEventListener('click', () => clearQuote());
  renderQuote();
  $('msgMenu').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-msg-act]');
    if (!btn || !menuMsgId) return;
    const msg = state.messages.find(m => m.id === menuMsgId);
    const act = btn.dataset.msgAct;
    closeMsgMenu();
    if (!msg) return;
    if (act === 'copy') {
      const text = msg.kind === 'file' ? (msg.file_name || '')
        : msg.kind === 'redpacket' ? `[红包] ${decodeContent(msg.content).text || state.packets.get(msg.packet_id)?.blessing || '恭喜发财，大吉大利'}`
          : decodeContent(msg.content).text;
      await copyText(text);
      toast('已复制', 'ok');
    } else if (act === 'quote') {
      setQuote(msg);
    } else if (act === 'recall') {
      if (msg.kind === 'system' || msg.user_id !== state.user?.id) return;
      if (msg.kind === 'redpacket') { toast('红包消息不能撤回', 'err'); return; }
      // 先本地立即替换为提示，网络请求后台进行（乐观更新）
      const roomId = msg.room_id;
      const cached = state.messageCache.get(roomId);
      const snapshot = {
        messages: [...state.messages],
        cache: cached ? [...cached] : null,
        last: state.lastMessages.get(roomId)
      };
      state.deletedIds.add(msg.id);
      removeUnreadMessage(roomId, msg.id);
      replaceWithSystemMessage(roomId, msg.id, '你删除了一条消息', state.user.id, msg.created_at);
      // 数据库里写入一条持久化的系统提示，再删除原消息；刷新后提示仍在
      const recallRow = {
        id: crypto.randomUUID(), room_id: roomId, user_id: state.user.id,
        content: `recall:${msg.id}|删除了一条消息`, kind: 'system',
        created_at: msg.created_at
      };
      void Promise.resolve(api.recallMessage(recallRow, msg.id, msg.file_url)).then((res) => {
        if (!res?.error) return;
        // 失败回滚：恢复原消息，移除刚插入的提示
        state.deletedIds.delete(msg.id);
        state.messages = snapshot.messages;
        if (snapshot.cache) state.messageCache.set(roomId, snapshot.cache);
        if (snapshot.last) state.lastMessages.set(roomId, snapshot.last);
        else state.lastMessages.delete(roomId);
        renderMessages(true);
        renderRooms();
        const reason = res.error?.message || res.error?.hint || '请稍后重试';
        toast('撤回失败：' + reason, 'err');
      }).catch((err) => {
        toast('撤回失败：' + (err?.message || '请稍后重试'), 'err');
      });
    }
  });

  $('messages').addEventListener('click', (e) => {
    const cancel = e.target.closest('[data-cancel-upload]');
    if (cancel) { cancelUpload(cancel.dataset.cancelUpload); return; }
    const rp = e.target.closest('.redpacket-card');
    if (rp) { void openRedpacket(rp.dataset.packet, rp.dataset.msg); return; }
    const img = e.target.closest('.bubble img');
    if (img) { openImageViewer(img.currentSrc || img.src); return; }
    const btn = e.target.closest('.file-download');
    if (btn) {
      e.preventDefault();
      void downloadFile(btn.dataset.url, btn.dataset.name || '文件');
    }
  });
  $('viewerClose').addEventListener('click', closeImageViewer);
  $('imageViewer').addEventListener('click', (e) => {
    if (e.target === $('imageViewer') || e.target === $('viewerStage')) closeImageViewer();
  });
  $('viewerZoomIn').addEventListener('click', () => zoomViewer(0.1));
  $('viewerZoomOut').addEventListener('click', () => zoomViewer(-0.1));
  $('imageViewer').addEventListener('wheel', (e) => {
    e.preventDefault();
    zoomViewer(e.deltaY < 0 ? 0.1 : -0.1);
  }, { passive: false });
  const viewerImg = $('viewerImage');
  viewerImg.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    viewer.dragging = true;
    viewer.sx = e.clientX - viewer.x;
    viewer.sy = e.clientY - viewer.y;
    viewerImg.classList.add('dragging');
    try { viewerImg.setPointerCapture(e.pointerId); } catch (_) {}
  });
  viewerImg.addEventListener('pointermove', (e) => {
    if (!viewer.dragging) return;
    viewer.x = e.clientX - viewer.sx;
    viewer.y = e.clientY - viewer.sy;
    applyViewerTransform();
  });
  const stopDrag = () => {
    if (!viewer.dragging) return;
    viewer.dragging = false;
    viewerImg.classList.remove('dragging');
  };
  viewerImg.addEventListener('pointerup', stopDrag);
  viewerImg.addEventListener('pointercancel', stopDrag);
  viewerImg.addEventListener('dblclick', (e) => {
    e.preventDefault();
    viewer.scale = 1; viewer.x = 0; viewer.y = 0;
    applyViewerTransform();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { closeMsgMenu(); closeMemberMenu(); closeProfileCard(); closeProfilePage(); }
    if ($('imageViewer').classList.contains('hide')) return;
    if (e.key === 'Escape') closeImageViewer();
    else if (e.key === '+' || e.key === '=') zoomViewer(0.1);
    else if (e.key === '-') zoomViewer(-0.1);
  });

  // 图片异步加载撑高容器后，若原本就在底部附近则跟随到底；
  // load 事件不冒泡，必须用捕获阶段。避免切会话时图片未加载完导致停在中间。
  $('messages').addEventListener('load', (e) => {
    if (e.target?.tagName !== 'IMG') return;
    const box = $('messages');
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 240;
    if (nearBottom) scrollBottom();
  }, true);

  // 消息加载失败时点击重试
  $('messages').addEventListener('click', (e) => {
    if (!e.target.closest('#retryLoadBtn')) return;
    const roomId = state.activeRoomId;
    if (!roomId) return;
    state.messageLoadError.delete(roomId);
    void loadMessages(roomId);
  });

  $('convList').addEventListener('click', (e) => {
    const row = e.target.closest('[data-room]');
    if (!row) return;
    const roomId = row.dataset.room;
    if (roomId === state.activeRoomId) return;
    state.activeRoomId = roomId;
    state.messages = state.messageCache.get(roomId) || [];
    // 无缓存时立刻进入加载态，先显示「加载消息中…」而不是空会话提示
    state.messageLoading = state.messages.length ? null : roomId;
    markRoomRead(roomId);
    clearQuote(false);
    $('viewChat').classList.remove('side-open');
    renderChatView();
    void loadMessages(roomId);
  });

  $('msgSearchBtn').addEventListener('click', () => {
    $('msgSearchBar').classList.toggle('hide');
    if (!$('msgSearchBar').classList.contains('hide')) $('msgSearchInput').focus();
    else { state.msgSearch = ''; $('msgSearchInput').value = ''; renderMessages(true, true); }
  });
  $('msgSearchClose').addEventListener('click', () => {
    $('msgSearchBar').classList.add('hide');
    state.msgSearch = ''; $('msgSearchInput').value = ''; renderMessages(true, true);
  });
  // 搜索时保留滚动位置且静默：既不整屏重播动画，也不把用户从当前位置拉到底部
  $('msgSearchInput').addEventListener('input', (e) => { state.msgSearch = e.target.value; renderMessages(true, true); });
  $('asideBtn').addEventListener('click', () => $('viewChat').classList.toggle('aside-open'));
  $('asideClose').addEventListener('click', () => $('viewChat').classList.remove('aside-open'));
  $('editRoomBtn').addEventListener('click', openEditRoom);
  $('manageMembersBtn').addEventListener('click', openManageMembers);
  $('memberSearchBtn').addEventListener('click', () => {
    const bar = $('memberSearchBar');
    const opening = bar.classList.contains('hide');
    bar.classList.toggle('hide', !opening);
    $('memberLabel').classList.toggle('searching', opening);
    if (opening) {
      $('botSearchBar').classList.add('hide');
      $('botLabel').classList.remove('searching');
      state.botSearch = '';
      $('botSearchInput').value = '';
      $('memberSearchInput').focus();
    } else { state.memberSearch = ''; $('memberSearchInput').value = ''; renderMembers(); }
  });
  $('memberSearchClose').addEventListener('click', () => {
    $('memberSearchBar').classList.add('hide');
    $('memberLabel').classList.remove('searching');
    state.memberSearch = '';
    $('memberSearchInput').value = '';
    renderMembers();
  });
  $('memberSearchInput').addEventListener('input', (e) => { state.memberSearch = e.target.value; renderMembers(); });
  $('memberSearchInput').addEventListener('keydown', (e) => {
    if (e.key === 'Escape') $('memberSearchClose').click();
  });
  $('botSearchBtn').addEventListener('click', () => {
    const bar = $('botSearchBar');
    const opening = bar.classList.contains('hide');
    bar.classList.toggle('hide', !opening);
    $('botLabel').classList.toggle('searching', opening);
    if (opening) {
      $('memberSearchBar').classList.add('hide');
      $('memberLabel').classList.remove('searching');
      state.memberSearch = '';
      $('memberSearchInput').value = '';
      $('botSearchInput').focus();
    } else { state.botSearch = ''; $('botSearchInput').value = ''; renderMembers(); }
  });
  $('botSearchClose').addEventListener('click', () => {
    $('botSearchBar').classList.add('hide');
    $('botLabel').classList.remove('searching');
    state.botSearch = '';
    $('botSearchInput').value = '';
    renderMembers();
  });
  $('botSearchInput').addEventListener('input', (e) => { state.botSearch = e.target.value; renderMembers(); });
  $('botSearchInput').addEventListener('keydown', (e) => {
    if (e.key === 'Escape') $('botSearchClose').click();
  });
  $('editNoticeBtn').addEventListener('click', openEditNotice);
  $('dissolveGroupBtn').addEventListener('click', openDissolveGroup);
  $('leaveGroupBtn').addEventListener('click', openLeaveGroup);
  window.addEventListener('resize', () => { if (!$('roomNotice').classList.contains('hide')) renderRoomNotice(); });
  $('roomNoticeExpand').addEventListener('click', () => {
    const box = $('roomNotice');
    const expanded = box.classList.toggle('expanded');
    $('roomNoticeExpand').textContent = expanded ? '收起' : '查看全文';
  });
  $('roomNoticeClose').addEventListener('click', () => {
    if (state.activeRoomId) state.noticeDismissed.add(state.activeRoomId);
    $('roomNotice').classList.add('hide');
  });
  $('sideToggle').addEventListener('click', () => $('viewChat').classList.toggle('side-open'));

  $('emojiBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    $('mentionPanel').classList.add('hide');
    $('emojiPanel').classList.toggle('hide');
  });
  $('filePassBtn').addEventListener('click', openFilePass);
  $('signinBtn').addEventListener('click', openSignin);
  $('imageBtn').addEventListener('click', () => $('imageInput').click());
  $('fileBtn').addEventListener('click', () => $('fileInput').click());
  $('redpackBtn').addEventListener('click', () => void openSendRedpacket());
  initSparkCanvas();
  $('imageInput').addEventListener('change', (e) => { if (e.target.files[0]) void attachFile(e.target.files[0], 'image'); e.target.value = ''; });
  $('fileInput').addEventListener('change', (e) => { if (e.target.files[0]) void attachFile(e.target.files[0], 'file'); e.target.value = ''; });

  // 拖拽文件/图片到聊天区：复用现有的附件预览与发送流程
  const chatMain = document.querySelector('.chat-main');
  let dragDepth = 0;
  const hideDropOverlay = () => { dragDepth = 0; $('dropOverlay').classList.add('hide'); };
  chatMain?.addEventListener('dragenter', (e) => {
    if (!dragHasFiles(e)) return;
    e.preventDefault();
    dragDepth += 1;
    $('dropOverlay').classList.remove('hide');
  });
  chatMain?.addEventListener('dragover', (e) => {
    if (!dragHasFiles(e)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  });
  chatMain?.addEventListener('dragleave', (e) => {
    if (!dragHasFiles(e)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) hideDropOverlay();
  });
  chatMain?.addEventListener('drop', (e) => {
    if (!dragHasFiles(e)) return;
    e.preventDefault();
    hideDropOverlay();
    const files = [...(e.dataTransfer?.files || [])];
    if (!files.length) return;
    if (files.length > 1) toast('一次只能添加一个附件，已取第一个文件', 'ok');
    const file = files[0];
    void attachFile(file, file.type.startsWith('image/') ? 'image' : 'file');
  });
  document.addEventListener('dragover', (e) => { if (dragHasFiles(e)) e.preventDefault(); });
  document.addEventListener('drop', (e) => { if (dragHasFiles(e)) e.preventDefault(); });
  document.addEventListener('dragend', hideDropOverlay);
  document.addEventListener('dragleave', (e) => {
    if (e.clientX <= 0 || e.clientY <= 0 || e.clientX >= window.innerWidth || e.clientY >= window.innerHeight) {
      hideDropOverlay();
    }
  });

  $('attachmentRemove').addEventListener('click', clearAttachment);
  $('messageInput').addEventListener('input', (e) => { autoResize(e.target); syncPendingMentions(); syncSendState(); });
  $('mentionBtn').addEventListener('click', openMentionPicker);
  $('messageInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); void sendMessage(); }
  });
  $('messageInput').addEventListener('paste', (e) => {
    const file = [...(e.clipboardData?.files || [])].find(f => f.type.startsWith('image/'));
    if (file) { e.preventDefault(); void attachFile(file, 'image'); }
  });
  $('sendBtn').addEventListener('click', () => void sendMessage());

  $('addFriendBtn').addEventListener('click', openAddFriend);
  $('refreshFriendsBtn').addEventListener('click', async () => { await Promise.all([reloadFriends(), reloadRequests()]); toast('已刷新'); });
  $('friendList').addEventListener('click', (e) => {
    const chat = e.target.closest('[data-chat-peer]');
    if (chat) { void openDm(chat.dataset.chatPeer); return; }
    const del = e.target.closest('[data-remove-friend]');
    if (!del) return;
    const peer = del.dataset.removeFriend;
    const backup = state.friends;
    state.friends = state.friends.filter(f =>
      !((f.user_id === state.user.id && f.friend_id === peer) ||
        (f.friend_id === state.user.id && f.user_id === peer)));
    dropDmForPeer(peer);
    renderFriends(); renderChatView();
    toast('已删除好友及私聊记录');
    void (async () => {
      try { await api.removeFriend(state.user.id, peer); await reloadRooms(); renderChatView(); }
      catch (err) { state.friends = backup; await reloadRooms(); renderAll(); toast('删除失败：' + err.message, 'err'); }
    })();
  });
  $('requestList').addEventListener('click', (e) => {
    const accept = e.target.closest('[data-accept]');
    const reject = e.target.closest('[data-reject]');
    if (!accept && !reject) return;
    const id = accept?.dataset.accept || reject?.dataset.reject;
    if (String(id).startsWith('tmp:')) {
      state.requests = state.requests.filter(r => r.id !== id);
      renderRequests(); updateBadges();
      toast('已撤回申请');
      return;
    }
    const backupRequests = state.requests;
    const backupFriends = state.friends;
    state.requests = state.requests.filter(r => r.id !== id);
    if (accept) {
      const from = accept.dataset.from;
      const to = accept.dataset.to;
      const exists = state.friends.some(f =>
        (f.user_id === from && f.friend_id === to) || (f.user_id === to && f.friend_id === from));
      if (!exists) state.friends = [{ user_id: from, friend_id: to, created_at: new Date().toISOString() }, ...state.friends];
    }
    renderRequests(); renderFriends(); updateBadges();
    if (accept) void ensureDmRooms();
    toast(accept ? '已添加好友' : '已处理申请', 'ok');
    void (async () => {
      try {
        if (accept) await api.acceptRequest(id, accept.dataset.from, accept.dataset.to);
        else await api.rejectRequest(id);
      } catch (err) {
        state.requests = backupRequests;
        state.friends = backupFriends;
        renderAll();
        toast('操作失败：' + err.message, 'err');
      }
    })();
  });

  $('settingAvatarFile').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file || !state.user) return;
    try {
      toast('头像上传中…');
      const url = await api.uploadAvatar(file, state.user.id);
      state.pendingAvatarUrl = url;
      const avatar = $('settingsAvatar');
      avatar.style.background = 'transparent';
      avatar.innerHTML = `<img src="${url}" alt="">`;
      toast('头像已上传，点击「保存资料」生效', 'ok');
    } catch (err) { toast('头像上传失败：' + err.message, 'err'); }
  });

  $('setPasswordBtn').addEventListener('click', async () => {
    if (!state.user) { openAuth(); return; }
    const current = $('currentPassword').value;
    const next = $('newPassword').value;
    if (!current) { toast('请输入当前密码', 'err'); return; }
    if (next.length < 4) { toast('新密码至少 4 位', 'err'); return; }
    try {
      const profile = await api.setPassword(state.user.id, current, next);
      state.profile = profile;
      state.profiles.set(state.user.id, profile);
      $('currentPassword').value = '';
      $('newPassword').value = '';
      toast('密码已修改', 'ok');
    } catch (err) { toast('保存失败：' + err.message, 'err'); }
  });

  $('saveProfileBtn').addEventListener('click', async () => {
    if (!state.user) { openAuth(); return; }
    try {
      const patch = {
        display_name: $('settingName').value.trim() || state.profile.username,
        avatar_url: state.pendingAvatarUrl || state.profile.avatar_url || null,
        bio: $('settingBio').value.trim()
      };
      state.profile = await api.updateProfile(state.user.id, patch);
      state.profiles.set(state.user.id, state.profile);
      state.pendingAvatarUrl = null;
      renderAll();
      toast('资料已保存', 'ok');
    } catch (err) { toast('保存失败：' + err.message, 'err'); }
  });

  // —— 个人主页 / 在线状态 ——
  const applySavedProfile = (profile) => {
    state.profile = profile;
    state.profiles.set(profile.id, profile);
    renderSettings();
    renderProfileRefresh(false);
    if (profileCardId) renderProfileCard(profileCardId);
    if (profilePageId) renderProfilePage(profilePageId);
  };
  $('homeCoverPicker').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-cover]');
    if (!btn) return;
    homeCoverDraft = btn.dataset.cover;
    $('homeCoverPicker').querySelectorAll('[data-cover]').forEach(b =>
      b.classList.toggle('active', b === btn));
  });
  $('presenceOptions').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-presence]');
    if (!btn) return;
    presenceDraft = btn.dataset.presence;
    renderPresenceDraft();
  });
  $('presenceText').addEventListener('input', () => {
    if (presenceDraft === 'custom') renderPresenceDraft();
  });
  $('saveHomeBtn').addEventListener('click', async () => {
    if (!state.user) { openAuth(); return; }
    const interests = $('homeInterests').value.split(/[,，、\s]+/).map(s => s.trim()).filter(Boolean).slice(0, 8);
    const home = {
      title: $('homeTitle').value.trim(),
      status: $('homeStatus').value.trim(),
      tagline: $('homeTagline').value.trim(),
      location: $('homeLocation').value.trim(),
      birthday: $('homeBirthday').value,
      cover: homeCoverDraft,
      interests
    };
    try {
      const profile = await api.updateProfileHome(state.user.id, home);
      applySavedProfile(profile);
      toast('个人主页已保存', 'ok');
    } catch (err) { toast('保存失败：' + err.message, 'err'); }
  });
  $('savePresenceBtn').addEventListener('click', async () => {
    if (!state.user) { openAuth(); return; }
    try {
      const profile = await api.updateProfileHome(
        state.user.id, {}, presenceDraft, $('presenceText').value.trim());
      applySavedProfile(profile);
      toast('在线状态已更新', 'ok');
    } catch (err) { toast('保存失败：' + err.message, 'err'); }
  });
}

function buildEmojiPanel() {
  $('emojiPanel').innerHTML = EMOJIS.map(e => `<button type="button" data-emoji="${e}">${e}</button>`).join('');
  $('emojiPanel').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-emoji]');
    if (!btn) return;
    const input = $('messageInput');
    const pos = input.selectionStart ?? input.value.length;
    input.value = input.value.slice(0, pos) + btn.dataset.emoji + input.value.slice(input.selectionEnd ?? pos);
    input.focus();
    input.setSelectionRange(pos + btn.dataset.emoji.length, pos + btn.dataset.emoji.length);
    autoResize(input);
    syncSendState();
  });
}

// 大图先本地压缩再上传：显著减少上传字节数，发送更快且不占用过多额度
async function optimizeImage(file) {
  if (!file?.type?.startsWith('image/') || file.size < 400 * 1024) return file;
  // 动图保持原样；透明 PNG 转 WebP 保留透明，避免压成黑底或原图直传
  if (!/^image\/(jpeg|png|webp)$/.test(file.type) || typeof createImageBitmap !== 'function') return file;
  try {
    let bitmap;
    try {
      bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    } catch (_) {
      bitmap = await createImageBitmap(file);
    }
    // 1280 长边足够聊天查看，体积比 1600 再小一截，上传明显更快
    const maxEdge = 1280;
    const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
    if (scale >= 1 && file.size < 800 * 1024) { bitmap.close?.(); return file; }
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close?.();

    let outType = 'image/jpeg';
    if (file.type === 'image/png') {
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
      let hasAlpha = false;
      for (let i = 3; i < data.length; i += 4 * 97) {
        if (data[i] < 250) { hasAlpha = true; break; }
      }
      if (hasAlpha) outType = 'image/webp';
    }
    const blob = await new Promise(resolve => canvas.toBlob(resolve, outType, 0.8));
    if (!blob || blob.size >= file.size) return file;
    const ext = outType === 'image/webp' ? '.webp' : '.jpg';
    return new File([blob], file.name.replace(/\.[^.]+$/, '') + ext, { type: outType, lastModified: Date.now() });
  } catch (_) { return file; }
}

async function attachFile(file, kind) {
  if (!state.user) { openAuth(); return; }
  if (kind === 'image') {
    const optimized = await optimizeImage(file);
    if (optimized !== file) { toast('图片已压缩，发送更快', 'ok'); file = optimized; }
  }
  const singleLimit = walletInfo().single;
  if (file.size > singleLimit) {
    toast(`当前凭证单文件上限 ${formatBytes(singleLimit)}，可升级文件传输凭证`, 'err');
    return;
  }
  // 只做本地预览，不上传；真正点击发送时才传，取消发送不会污染存储桶
  clearAttachment();
  const previewUrl = kind === 'image' ? URL.createObjectURL(file) : null;
  state.attachment = { kind, file, name: file.name, size: file.size, url: null, previewUrl };
  $('attachmentName').textContent = `${file.name} · ${formatBytes(file.size)}`;
  const thumb = $('attachmentThumb');
  if (thumb) {
    if (previewUrl) { thumb.src = previewUrl; thumb.classList.remove('hide'); }
    else { thumb.removeAttribute('src'); thumb.classList.add('hide'); }
  }
  $('attachment').classList.remove('hide');
  syncSendState();
}

function clearAttachment() {
  const prev = state.attachment;
  if (prev?.previewUrl) { try { URL.revokeObjectURL(prev.previewUrl); } catch (_) {} }
  state.attachment = null;
  $('attachment').classList.add('hide');
  const thumb = $('attachmentThumb');
  if (thumb) { thumb.removeAttribute('src'); thumb.classList.add('hide'); }
  syncSendState();
}

/* ========================= 火花图谱 ========================= */
// 布局：按聊天量把好友排布在多圈同心环上。火花越高 → 圈越靠内、节点越大、颜色越暖。
function sparkLevel(count, max) {
  if (max <= 0 || count <= 0) return 0;
  return Math.min(1, count / max);
}

function sparkColor(level) {
  // 0 灰蓝 → 0.5 橙 → 1 红
  if (level <= 0) return '#aab2bd';
  if (level < 0.5) return '#f0a04b';
  return '#f3564a';
}

// 基于 id 的确定性伪随机（0~1）：同一好友每次打开位置一致，不会刷新就乱跳，
// 但不同好友之间自然分散，避免同心圆均分角度那种过于整齐的排布。
function sparkJitter(id, salt = 0) {
  let h = 2166136261;
  const s = `${id}:${salt}`;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return ((h >>> 0) % 10000) / 10000;
}

function applySparkTransform() {
  const world = $('sparkWorld');
  if (!world) return;
  const v = state.sparkView;
  world.style.transform = `translate(${v.x}px, ${v.y}px) scale(${v.scale})`;
}

function renderSparkGraph() {
  const world = $('sparkWorld');
  if (!world) return;
  const me = state.profile;
  if (!me) { world.innerHTML = '<div class="spark-empty">登录后会显示你的火花图谱</div>'; return; }

  const friends = [...state.friends];
  if (!friends.length) {
    world.innerHTML = `<div class="spark-node spark-me" style="left:0;top:0">
      <div class="spark-avatar" style="width:96px;height:96px">${avatarHtml(me, 'avatar avatar-xl')}</div>
      <span class="spark-name">${escapeHtml(me.display_name || me.username || '我')}</span>
    </div><div class="spark-empty" style="top:calc(50% + 90px)">添加好友后，聊得越多火花越亮</div>`;
    applySparkTransform();
    return;
  }

  // 好友表是关系记录 {user_id, friend_id}，对方 id 要取「不是自己」的那一端
  const meId = state.user.id;
  const peers = friends.map(f => f.user_id === meId ? f.friend_id : f.user_id);
  const counts = peers.map(id => state.sparks.get(id) || 0);
  const max = Math.max(0, ...counts);
  // 火花越高离中心越近：半径按 level 反向映射（近 ~150，远 ~350），再叠加抖动保持自然
  const nodes = peers.map((id, i) => ({ id, c: counts[i], level: sparkLevel(counts[i], max) }));
  const count = nodes.length;
  const step = (Math.PI * 2) / count;
  const placed = nodes.map((item, i) => {
    // 均分角度做基底，再叠加 ±40% 抖动，避免规整
    const angle = (i / count) * Math.PI * 2 - Math.PI / 2
      + (sparkJitter(item.id, 1) - 0.5) * step * 0.8;
    const radius = 150 + (1 - item.level) * 200 + (sparkJitter(item.id, 2) - 0.5) * 60;
    const size = 42 + item.level * 46; // 42 ~ 88，火花越高圈越大
    const color = sparkColor(item.level);
    return { ...item, angle, radius, x: Math.cos(angle) * radius, y: Math.sin(angle) * radius, size, color };
  });

  const html = [];
  // 连线用 SVG 画：起点在自己头像边缘外(60px)、终点在好友头像边缘外，避免压在头像上
  const lines = placed.map(p => {
    const start = 60;
    const end = Math.max(start + 4, p.radius - p.size / 2 - 6);
    const x1 = Math.cos(p.angle) * start, y1 = Math.sin(p.angle) * start;
    const x2 = Math.cos(p.angle) * end, y2 = Math.sin(p.angle) * end;
    return `<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="${p.color}" stroke-width="1" opacity="0.5"/>`;
  }).join('');
  html.push(`<svg class="spark-lines" width="1" height="1">${lines}</svg>`);
  // 中心自己
  html.push(`<div class="spark-node spark-me" style="left:0;top:0">
    <div class="spark-avatar" style="width:104px;height:104px">${avatarHtml(me, 'avatar avatar-xl')}</div>
    <span class="spark-name">${escapeHtml(me.display_name || me.username || '我')}</span>
  </div>`);
  // 好友节点
  placed.forEach(p => {
    // 资料缺失时用 id 生成占位头像与短 id，不再统一显示「用户」红圈
    const profile = state.profiles.get(p.id) || { id: p.id, display_name: uidShort(p.id), username: uidShort(p.id) };
    const name = profile.display_name || profile.username || uidShort(p.id);
    const countBadge = p.c > 0 ? `<span class="spark-count" style="background:${p.color}">${p.c > 99 ? '99+' : p.c}</span>` : '';
    html.push(`<div class="spark-node" data-friend="${escapeHtml(p.id)}" style="left:${p.x.toFixed(1)}px;top:${p.y.toFixed(1)}px" title="${escapeHtml(name)} · ${p.c} 条消息">
      <div class="spark-avatar" style="width:${p.size.toFixed(0)}px;height:${p.size.toFixed(0)}px;border-color:${p.color}">${avatarHtml(profile, 'avatar avatar-md')}${countBadge}</div>
      <span class="spark-name">${escapeHtml(name)}</span>
    </div>`);
  });
  world.innerHTML = html.join('');
  applySparkTransform();
}

async function loadSparks(force = false) {
  if (!state.user) return;
  if (state.sparkLoaded && !force) return;
  try {
    const rows = await api.getSparkStats(state.user.id);
    state.sparks = new Map(rows.map(r => [r.userId, Number(r.count) || 0]));
    state.sparkLoaded = true;
    renderSparkGraph();
  } catch (err) {
    console.warn('火花统计加载失败', err);
    toast('火花统计加载失败：' + (err?.message || '请稍后重试'), 'err');
  }
}

async function openMoments() {
  if (!state.user) { openAuth(); return; }
  renderSparkGraph();
  await loadSparks();
}

function resetSparkView() {
  state.sparkView = { x: 0, y: 0, scale: 1 };
  applySparkTransform();
}

function initSparkCanvas() {
  const canvas = $('sparkCanvas');
  if (!canvas) return;
  let dragging = false, sx = 0, sy = 0, ox = 0, oy = 0;
  canvas.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.spark-node')) return; // 点击节点不拖动
    dragging = true;
    sx = e.clientX; sy = e.clientY;
    ox = state.sparkView.x; oy = state.sparkView.y;
    canvas.classList.add('dragging');
    try { canvas.setPointerCapture(e.pointerId); } catch (_) {}
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    state.sparkView.x = ox + (e.clientX - sx);
    state.sparkView.y = oy + (e.clientY - sy);
    applySparkTransform();
  });
  const stop = () => { dragging = false; canvas.classList.remove('dragging'); };
  canvas.addEventListener('pointerup', stop);
  canvas.addEventListener('pointercancel', stop);
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    const v = state.sparkView;
    const next = Math.min(2.6, Math.max(0.35, v.scale * (e.deltaY < 0 ? 1.1 : 0.9)));
    v.scale = next;
    applySparkTransform();
  }, { passive: false });
  canvas.addEventListener('click', (e) => {
    const node = e.target.closest('[data-friend]');
    if (node) void openDm(node.dataset.friend); // openDm 内部已切回聊天视图
  });
  $('sparkResetBtn')?.addEventListener('click', resetSparkView);
  $('sparkRefreshBtn')?.addEventListener('click', () => void loadSparks(true));
}

function botRoomNames(bot) {
  const ids = bot?.roomIds || [];
  return ids.map(id => state.rooms.find(r => r.id === id)?.name || uidShort(id)).join('、') || '未选择房间';
}
async function openBots(force = false) {
  if (!state.user) { openAuth(); return; }
  if (!force && botsLoaded) { renderBots(); return; }
  // 有缓存先秒开，后台再刷新，避免每次都停在“正在加载机器人…”
  if (!Array.isArray(state.bots) || !state.bots.length) {
    state.bots = readBotsCache(state.user.id);
  }
  if (state.bots.length) renderBots();
  else $('botList').innerHTML = botSkeletonHtml();
  try {
    const bots = await api.listBots(state.user.id);
    state.bots = bots;
    botsLoaded = true;
    writeBotsCache(state.user.id, bots);
    renderBots();
    if (state.activeRoomId) renderAside();
  } catch (err) {
    if (state.bots.length) { toast('机器人刷新失败，已显示缓存', 'err'); return; }
    $('botList').innerHTML = `<div class="empty-hint">加载失败：${escapeHtml(err.message)}</div>`;
    toast('机器人加载失败：' + err.message, 'err');
  }
}
function renderBots() {
  const bots = Array.isArray(state.bots) ? state.bots : [];
  if (!bots.length) {
    $('botList').innerHTML = '<div class="empty-hint">还没有机器人，点击右上角「创建机器人」开始接入。</div>';
    return;
  }
  $('botList').innerHTML = bots.map(b => `<div class="bot-card">
    <span class="bot-avatar"><svg class="ico"><use href="#i-bot"></use></svg></span>
    <div class="bot-main">
      <b>${escapeHtml(b.name || '机器人')}</b>
      <small>${b.active === false ? '已停用' : '运行中'} · 可访问：${escapeHtml(botRoomNames(b))}</small>
      <div class="bot-token"><code>${escapeHtml(b.token || '')}</code></div>
      <div class="bot-actions">
        <button class="small-btn" type="button" data-bot-copy="${escapeHtml(b.id)}">复制令牌</button>
        <button class="small-btn" type="button" data-bot-docs="${escapeHtml(b.id)}">API 文档</button>
        <button class="small-btn danger" type="button" data-bot-del="${escapeHtml(b.id)}">删除</button>
      </div>
    </div>
  </div>`).join('');
}
function openCreateBot() {
  if (!state.user) { openAuth(); return; }
  const rooms = state.rooms.filter(r => r.kind === 'group' || r.kind === 'lobby');
  openModal('创建机器人', `
    <label class="field"><span>机器人名称</span>
      <input type="text" id="botNameInput" maxlength="30" placeholder="例如：小助手"></label>
    <div class="aside-label" style="margin-top:12px">可访问的会话</div>
    <div id="botRoomChecks" class="modal-list">
      ${rooms.length ? rooms.map(r => `<label class="pick-row"><input type="checkbox" value="${escapeHtml(r.id)}" checked>
        <span class="info"><b>${escapeHtml(r.name || '未命名会话')}</b><small>${r.kind === 'lobby' ? '公共大厅' : '群聊'}</small></span></label>`).join('')
        : '<div class="empty-hint">暂无可授权的群聊或大厅</div>'}
    </div>
    <p class="settings-hint" style="margin-top:10px">机器人只能读取所选会话的消息，并通过 API 向这些会话发消息。</p>
  `, [
    { label: '取消' },
    { label: '创建', kind: 'primary', handler: async () => {
      const name = ($('botNameInput').value || '').trim();
      if (!name) { toast('请填写机器人名称', 'err'); return; }
      const roomIds = [...document.querySelectorAll('#botRoomChecks input:checked')].map(x => x.value);
      try {
        const res = await api.createBot(state.user.id, name, roomIds);
        if (!res?.ok) { toast(res?.error || '创建失败', 'err'); return; }
        closeMask('modalMask');
        botsLoaded = false;
        await openBots(true);
        toast('机器人已创建', 'ok');
        if (res.bot) openBotDocs(res.bot);
      } catch (err) { toast('创建失败：' + err.message, 'err'); }
    } }
  ]);
}
function openBotDocs(bot = null) {
  const base = CONFIG.botApiBase;
  const token = bot?.token || '<BOT_TOKEN>';
  const room = bot?.roomIds?.[0] || '<ROOM_ID>';
  const botId = bot?.id || '<BOT_ID>';
  const curlRooms = `curl -X POST "${base}/rooms" \\
  -H "Content-Type: application/json" \\
  -d '{"token":"${token}"}'`;
  const curlPoll = `curl -X POST "${base}/poll" \\
  -H "Content-Type: application/json" \\
  -d '{"token":"${token}","room":"${room}","limit":50}'`;
  const curlSend = `curl -X POST "${base}/send" \\
  -H "Content-Type: application/json" \\
  -d '{"token":"${token}","room":"${room}","content":"你好，我是机器人"}'`;
  const nodeDemo = `const BASE = '${base}';
const TOKEN = '${token}';
const ROOM = '${room}';
const BOT_ID = '${botId}';
let after = null;

async function api(path, body) {
  const r = await fetch(BASE + '/' + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  return r.json();
}

async function tick() {
  const res = await api('poll', { token: TOKEN, room: ROOM, after, limit: 50 });
  if (res.ok) for (const m of res.messages) {
    after = m.createdAt;
    if (m.userId !== BOT_ID && m.content.includes('你好')) {
      await api('send', { token: TOKEN, room: ROOM, content: '你好，我是机器人' });
    }
  }
}
setInterval(tick, 3000);`;
  openModal('机器人 API 文档', `
    <div class="bot-docs">
      <p>机器人通过 KCE 机器人 API 接入，接口地址不会暴露底层数据库。令牌等同于机器人密码，请勿泄露。</p>
      <h4>接口地址</h4>
      <pre>${escapeHtml(base)}</pre>
      <h4>1. 获取可访问会话</h4>
      <pre>${escapeHtml(curlRooms)}</pre>
      <h4>2. 轮询聊天消息</h4>
      <p><code>after</code> 传上一次最后一条的 <code>createdAt</code>，即可只拉新消息。</p>
      <pre>${escapeHtml(curlPoll)}</pre>
      <h4>3. 发送消息</h4>
      <pre>${escapeHtml(curlSend)}</pre>
      <h4>4. Node.js 自动回复示例</h4>
      <pre>${escapeHtml(nodeDemo)}</pre>
      <h4>说明</h4>
      <p>消息长度 1-2000 字；机器人只能访问创建时勾选的会话；轮询到的消息包含文本、图片和文件元数据。机器人发送的消息会以机器人身份显示在群聊中。</p>
    </div>
  `, [{ label: '知道了' }]);
  $('modalBox').classList.add('docs-modal');
}

function feedTierInfo() {
  const info = walletInfo();
  const tier = info.tier?.id;
  const active = info.active;
  if (active && tier === 'supreme') {
    return { files: true, limit: 20 * 1024 * 1024, count: 2, label: '至尊版 · 最多 2 个动态附件，单文件 20MB' };
  }
  if (active && tier === 'flagship') {
    return { files: true, limit: 10 * 1024 * 1024, count: 1, label: '旗舰版 · 最多 1 个动态附件，单文件 10MB' };
  }
  return { files: false, limit: 0, count: 0, label: '基础版/进阶版不支持动态附件，旗舰版 1 个 10MB / 至尊版 2 个 20MB' };
}
async function openFeed(force = false) {
  if (!force && feedLoaded) { renderFeed(); return; }
  // 有缓存先秒开，网络请求在后台刷新；首次进入才显示骨架屏
  if (!Array.isArray(state.feedPosts) || !state.feedPosts.length) {
    state.feedPosts = readFeedCache();
  }
  if (state.feedPosts.length) renderFeed();
  else $('feedList').innerHTML = feedSkeletonHtml();
  try {
    const posts = await api.listPosts(30, state.user?.id || null);
    state.feedPosts = posts;
    feedLoaded = true;
    writeFeedCache(posts);
    renderFeed();
  } catch (err) {
    if (state.feedPosts.length) { toast('动态刷新失败，已显示缓存', 'err'); return; }
    $('feedList').innerHTML = `<div class="feed-empty">加载失败：${escapeHtml(err.message)}</div>`;
    toast('动态加载失败：' + err.message, 'err');
  }
}
function renderFeed() {
  const posts = Array.isArray(state.feedPosts) ? state.feedPosts : [];
  if (!posts.length) {
    $('feedList').innerHTML = '<div class="feed-empty">还没有动态，来发布第一条吧。</div>';
    return;
  }
  $('feedList').innerHTML = posts.map(p => feedPostHtml(p)).join('');
}
function feedCommentHtml(c, parentMap, { isReply = false, canModerate = false } = {}) {
  const a = c.author || {};
  const author = {
    id: c.userId, display_name: a.displayName || uidShort(c.userId),
    username: a.username, avatar_url: a.avatarUrl, equip_frame: a.equipFrame
  };
  const parent = c.parentId ? parentMap.get(c.parentId) : null;
  const parentName = parent ? (parent.author?.displayName || uidShort(parent.userId)) : '';
  const canDelete = c.userId === state.user?.id || canModerate;
  return `<div class="feed-comment ${isReply ? 'is-reply' : ''}" data-comment-id="${escapeHtml(c.id)}" data-user-id="${escapeHtml(c.userId)}" data-post-id="${escapeHtml(c.postId)}">
    ${avatarHtml(author, 'avatar avatar-sm')}
    <div class="feed-comment-body">
      <div class="feed-comment-head"><b>${escapeHtml(author.display_name)}</b>
        ${parentName ? `<span class="comment-reply-to">回复 @${escapeHtml(parentName)}</span>` : ''}
        <span class="feed-comment-time">${escapeHtml(formatTime(c.createdAt))}</span>
      </div>
      <div class="feed-comment-text">${escapeHtml(c.content || '')}</div>
      <div class="feed-comment-actions">
        <button type="button" class="comment-link ${c.likedByMe ? 'liked' : ''}" data-like-comment="${escapeHtml(c.id)}" data-post-id="${escapeHtml(c.postId)}">
          <svg class="ico"><use href="#i-heart"></use></svg><span>${c.likeCount || 0}</span>
        </button>
        <button type="button" class="comment-link" data-reply-comment="${escapeHtml(c.id)}" data-post-id="${escapeHtml(c.postId)}" data-reply-name="${escapeHtml(author.display_name)}">回复</button>
        ${canDelete ? `<button type="button" class="comment-link danger" data-delete-comment="${escapeHtml(c.id)}" data-post-id="${escapeHtml(c.postId)}">删除</button>` : ''}
      </div>
    </div>
  </div>`;
}
function feedCommentsHtml(postId) {
  if (state.postCommentsLoading.has(postId)) return '<div class="feed-comments-empty">评论加载中…</div>';
  const list = state.postComments.get(postId);
  if (!Array.isArray(list)) return '<div class="feed-comments-empty">评论加载中…</div>';
  const parentMap = new Map(list.map(c => [c.id, c]));
  const post = feedPostById(postId);
  const canModerate = post?.userId === state.user?.id;
  // 只保留一层楼中楼：任何深度的回复都归到最顶层评论下面，避免无限套娃
  const rootOf = (c) => {
    let cur = c, guard = 0;
    while (cur.parentId && parentMap.has(cur.parentId) && guard++ < 100) cur = parentMap.get(cur.parentId);
    return cur;
  };
  const roots = [];
  const repliesByRoot = new Map();
  list.forEach(c => {
    const root = rootOf(c);
    if (root.id === c.id) roots.push(c);
    else {
      if (!repliesByRoot.has(root.id)) repliesByRoot.set(root.id, []);
      repliesByRoot.get(root.id).push(c);
    }
  });
  const reply = state.postReplyTo.get(postId);
  return `<div class="feed-comments-list">
    ${roots.length ? roots.map(root => `<div class="feed-comment-thread">
      ${feedCommentHtml(root, parentMap, { canModerate })}
      ${(repliesByRoot.get(root.id) || []).length ? `<div class="feed-comment-children">
        ${repliesByRoot.get(root.id).map(c => feedCommentHtml(c, parentMap, { isReply: true, canModerate })).join('')}
      </div>` : ''}
    </div>`).join('') : '<div class="feed-comments-empty">还没有评论，来抢沙发。</div>'}
  </div>
  <form class="feed-comment-form" data-comment-form="${escapeHtml(postId)}">
    ${reply ? `<div class="feed-comment-reply-hint">回复 @${escapeHtml(reply.name)}
      <button type="button" data-cancel-reply="${escapeHtml(postId)}">取消</button></div>` : ''}
    <input type="text" name="comment" maxlength="500" autocomplete="off"
      placeholder="${reply ? `回复 @${escapeHtml(reply.name)}` : '写评论…'}">
    <button class="small-btn primary" type="submit">发送</button>
  </form>`;
}
function feedPostHtml(p, { showActions = true, showSocial = showActions } = {}) {
  const a = p.author || {};
  const author = {
    id: p.userId, display_name: a.displayName || uidShort(p.userId),
    username: a.username, avatar_url: a.avatarUrl, equip_frame: a.equipFrame
  };
  const images = Array.isArray(p.images) ? p.images : [];
  const files = Array.isArray(p.files) ? p.files : [];
  const commentsOpen = state.openPostComments.has(p.id);
  const social = showSocial ? `<div class="feed-social">
    <button type="button" class="feed-social-btn ${p.likedByMe ? 'liked' : ''}" data-like-post="${escapeHtml(p.id)}">
      <svg class="ico"><use href="#i-heart"></use></svg><span>${p.likeCount || 0}</span>
    </button>
    <button type="button" class="feed-social-btn ${commentsOpen ? 'active' : ''}" data-comment-post="${escapeHtml(p.id)}">
      <svg class="ico"><use href="#i-chat"></use></svg><span>${p.commentCount || 0}</span>
    </button>
  </div>
  <div class="feed-comments ${commentsOpen ? '' : 'hide'}" data-comments-for="${escapeHtml(p.id)}">${commentsOpen ? feedCommentsHtml(p.id) : ''}</div>` : '';
  return `<div class="feed-card" data-feed-post="${escapeHtml(p.id)}" data-user-id="${escapeHtml(p.userId)}">
    <div class="feed-head">
      ${avatarHtml(author)}
      <div class="feed-author">
        <b>${escapeHtml(author.display_name)}</b>
        <small>@${escapeHtml(author.username || uidShort(p.userId))} · ${escapeHtml(profileIdText(p.userId))}</small>
      </div>
      <span class="feed-time">${escapeHtml(formatTime(p.createdAt))}</span>
      ${showActions && p.userId === state.user?.id ? `<div class="feed-own-actions">
        <button class="icon-btn" type="button" data-feed-edit="${escapeHtml(p.id)}" title="编辑动态" aria-label="编辑动态"><svg class="ico"><use href="#i-edit"></use></svg></button>
        <button class="icon-btn" type="button" data-feed-del="${escapeHtml(p.id)}" title="删除动态" aria-label="删除动态"><svg class="ico"><use href="#i-trash"></use></svg></button>
      </div>` : ''}
    </div>
    ${p.content ? `<div class="feed-content">${escapeHtml(p.content)}</div>` : ''}
    ${images.length ? `<div class="feed-images">${images.map(url =>
      `<img src="${escapeHtml(url)}" alt="动态图片" loading="lazy" decoding="async">`).join('')}</div>` : ''}
    ${files.length ? `<div class="feed-files">${files.map((f, fi) =>
      `<div class="feed-file"><svg class="ico"><use href="#i-file"></use></svg>
        <span>${escapeHtml(f.name || '附件')}</span><small>${escapeHtml(formatBytes(f.size || 0))}</small>
        <button class="small-btn" type="button" data-feed-download="${escapeHtml(p.id)}:${fi}">下载</button>
      </div>`).join('')}</div>` : ''}
    ${social}
  </div>`;
}
function feedPostById(postId) {
  return (state.feedPosts || []).find(p => p.id === postId)
    || (profilePosts || []).find(p => p.id === postId);
}
function refreshPostCommentsSection(postId) {
  document.querySelectorAll(`[data-comments-for="${postId}"]`).forEach(box => {
    box.classList.toggle('hide', !state.openPostComments.has(postId));
    if (state.openPostComments.has(postId)) box.innerHTML = feedCommentsHtml(postId);
  });
}
function refreshPostSocialCounts(postId) {
  const post = feedPostById(postId);
  if (!post) return;
  document.querySelectorAll(`[data-like-post="${postId}"]`).forEach(like => {
    like.classList.toggle('liked', !!post.likedByMe);
    const n = like.querySelector('span');
    if (n) n.textContent = String(post.likeCount || 0);
  });
  document.querySelectorAll(`[data-comment-post="${postId}"]`).forEach(comment => {
    comment.classList.toggle('active', state.openPostComments.has(postId));
    const n = comment.querySelector('span');
    if (n) n.textContent = String(post.commentCount || 0);
  });
}
async function togglePostLike(postId) {
  if (!state.user) return;
  if (state.postLikePending.has(postId)) return;
  const post = feedPostById(postId);
  if (!post) return;
  const prevLiked = !!post.likedByMe;
  const prevCount = Number(post.likeCount || 0);
  // 先本地切换，点击立即有反馈；服务端失败再回滚
  post.likedByMe = !prevLiked;
  post.likeCount = Math.max(0, prevCount + (post.likedByMe ? 1 : -1));
  refreshPostSocialCounts(postId);
  state.postLikePending.add(postId);
  try {
    const res = await api.togglePostLike(state.user.id, postId);
    if (!res?.ok) throw new Error(res?.error || '点赞失败');
    post.likedByMe = !!res.liked;
    post.likeCount = res.count || 0;
  } catch (err) {
    post.likedByMe = prevLiked;
    post.likeCount = prevCount;
    toast('点赞失败：' + err.message, 'err');
  } finally {
    state.postLikePending.delete(postId);
    refreshPostSocialCounts(postId);
  }
}
async function loadPostComments(postId, force = false) {
  if (!force && state.postCommentsLoading.has(postId)) return;
  state.postCommentsLoading.add(postId);
  refreshPostCommentsSection(postId);
  try {
    const list = await api.listPostComments(postId, state.user?.id || null);
    state.postComments.set(postId, list);
  } catch (err) {
    if (!state.postComments.has(postId)) state.postComments.set(postId, []);
    toast('评论加载失败：' + err.message, 'err');
  } finally {
    state.postCommentsLoading.delete(postId);
    refreshPostCommentsSection(postId);
  }
}
async function togglePostComments(postId) {
  if (state.openPostComments.has(postId)) {
    state.openPostComments.delete(postId);
    refreshPostCommentsSection(postId);
    refreshPostSocialCounts(postId);
    return;
  }
  state.openPostComments.add(postId);
  refreshPostCommentsSection(postId);
  refreshPostSocialCounts(postId);
  await loadPostComments(postId);
}
function refreshCommentLikeUi(commentId, comment) {
  document.querySelectorAll(`[data-like-comment="${commentId}"]`).forEach(btn => {
    btn.classList.toggle('liked', !!comment.likedByMe);
    const n = btn.querySelector('span');
    if (n) n.textContent = String(comment.likeCount || 0);
  });
}
async function toggleCommentLike(commentId, postId) {
  if (!state.user) return;
  if (state.commentLikePending.has(commentId)) return;
  const list = state.postComments.get(postId) || [];
  const c = list.find(x => x.id === commentId);
  if (!c) return;
  const prevLiked = !!c.likedByMe;
  const prevCount = Number(c.likeCount || 0);
  c.likedByMe = !prevLiked;
  c.likeCount = Math.max(0, prevCount + (c.likedByMe ? 1 : -1));
  refreshCommentLikeUi(commentId, c);
  state.commentLikePending.add(commentId);
  try {
    const res = await api.toggleCommentLike(state.user.id, commentId);
    if (!res?.ok) throw new Error(res?.error || '点赞失败');
    c.likedByMe = !!res.liked;
    c.likeCount = res.count || 0;
  } catch (err) {
    c.likedByMe = prevLiked;
    c.likeCount = prevCount;
    toast('点赞失败：' + err.message, 'err');
  } finally {
    state.commentLikePending.delete(commentId);
    refreshCommentLikeUi(commentId, c);
  }
}
function setCommentReply(postId, commentId, name) {
  state.postReplyTo.set(postId, { id: commentId, name });
  refreshPostCommentsSection(postId);
  requestAnimationFrame(() => {
    document.querySelector(`[data-comment-form="${postId}"] input[name="comment"]`)?.focus();
  });
}
function deletePostComment(commentId, postId) {
  openModal('删除评论', '确定删除这条评论/回复吗？删除后无法恢复。', [
    { label: '取消' },
    { label: '删除', kind: 'danger', handler: async () => {
      try {
        const res = await api.deletePostComment(state.user.id, commentId);
        if (!res?.ok) { toast(res?.error || '删除失败', 'err'); return; }
        closeMask('modalMask');
        await loadPostComments(postId, true);
        const post = feedPostById(postId);
        if (post) post.commentCount = (state.postComments.get(postId) || []).length;
        refreshPostSocialCounts(postId);
        toast('评论已删除', 'ok');
      } catch (err) { toast('删除失败：' + err.message, 'err'); }
    } }
  ]);
}
async function submitPostComment(postId, input) {
  if (!state.user || !input) return;
  const text = String(input.value || '').trim();
  if (!text) return;
  const reply = state.postReplyTo.get(postId);
  input.disabled = true;
  try {
    const res = await api.addPostComment(state.user.id, postId, text, reply?.id || null);
    if (!res?.ok) { toast(res?.error || '评论失败', 'err'); return; }
    state.postReplyTo.delete(postId);
    const post = feedPostById(postId);
    if (post) post.commentCount = (post.commentCount || 0) + 1;
    await loadPostComments(postId, true);
    refreshPostSocialCounts(postId);
    requestAnimationFrame(() => {
      document.querySelector(`[data-comment-form="${postId}"] input[name="comment"]`)?.focus();
    });
  } catch (err) {
    toast('评论失败：' + err.message, 'err');
  } finally {
    input.disabled = false;
  }
}
function renderFeedPicks() {
  const list = $('feedPickList');
  if (!list) return;
  const rows = [
    ...feedPicks.images.map((f, i) => ({ key: `image:${i}`, name: `图片 ${i + 1} · ${f.name || '已上传图片'}`, size: f.size || 0 })),
    ...feedPicks.files.map((f, i) => ({ key: `file:${i}`, name: `文件 ${i + 1} · ${f.name || '附件'}`, size: f.size || 0 }))
  ];
  list.innerHTML = rows.map(r => `<div class="feed-pick-row">
    <svg class="ico"><use href="#i-file"></use></svg>
    <span>${escapeHtml(r.name)}</span><small>${escapeHtml(formatBytes(r.size))}</small>
    <button class="icon-btn" type="button" data-feed-remove="${r.key}" aria-label="移除"><svg class="ico"><use href="#i-close"></use></svg></button>
  </div>`).join('');
}
function openPostComposer(post = null) {
  if (!state.user) { openAuth(); return; }
  feedPicks = {
    editingId: post?.id || null,
    images: (Array.isArray(post?.images) ? post.images : []).map(url => ({ url, name: '已上传图片', size: 0 })),
    files: (Array.isArray(post?.files) ? post.files : []).map(f => ({ ...f, existing: true }))
  };
  const tier = feedTierInfo();
  const initialText = post?.content || '';
  openModal(post ? '编辑动态' : '发布动态', `
    <div class="feed-field">
      <span>说点什么</span>
      <textarea id="feedText" maxlength="2000" placeholder="分享你的新鲜事…">${escapeHtml(initialText)}</textarea>
      <span class="feed-counter" id="feedCounter">${initialText.length} / 2000</span>
    </div>
    <div class="feed-composer-actions">
      <button class="soft-btn" id="feedAddImages" type="button">添加图片（最多 5 张）</button>
      <button class="soft-btn" id="feedAddFiles" type="button"${tier.files ? '' : ' disabled'}>添加文件</button>
      <input type="file" id="feedImageInput" accept="image/*" multiple hidden>
      <input type="file" id="feedFileInput" multiple hidden>
    </div>
    <div class="feed-pick-list" id="feedPickList"></div>
    <p class="feed-tier-hint">${escapeHtml(tier.label)}。文字最多 2000 字，图片最多 5 张。</p>
  `, [
    { label: '取消' },
    { label: post ? '保存修改' : '发布', kind: 'primary', handler: () => publishPost(tier, post?.id) }
  ]);
  $('feedText').addEventListener('input', (e) => {
    $('feedCounter').textContent = `${e.target.value.length} / 2000`;
  });
  $('feedAddImages').addEventListener('click', () => $('feedImageInput').click());
  $('feedAddFiles').addEventListener('click', () => $('feedFileInput').click());
  $('feedImageInput').addEventListener('change', (e) => {
    const picked = [...(e.target.files || [])];
    const room = 5 - feedPicks.images.length;
    if (room <= 0) { toast('最多添加 5 张图片', 'err'); e.target.value = ''; return; }
    feedPicks.images.push(...picked.slice(0, room).map(file => ({ file, name: file.name, size: file.size })));
    if (picked.length > room) toast('最多添加 5 张图片', 'err');
    renderFeedPicks();
    e.target.value = '';
  });
  $('feedFileInput').addEventListener('change', (e) => {
    const picked = [...(e.target.files || [])];
    const oversized = picked.filter(f => f.size > tier.limit);
    if (oversized.length) { toast(`文件不能超过 ${formatBytes(tier.limit)}`, 'err'); e.target.value = ''; return; }
    const room = tier.count - feedPicks.files.length;
    feedPicks.files.push(...picked.slice(0, room).map(file => ({ file, name: file.name, size: file.size })));
    if (picked.length > room) toast(`最多附带 ${tier.count} 个文件`, 'err');
    renderFeedPicks();
    e.target.value = '';
  });
  $('feedPickList').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-feed-remove]');
    if (!btn) return;
    const [kind, idx] = btn.dataset.feedRemove.split(':');
    if (kind === 'image') feedPicks.images.splice(Number(idx), 1);
    else feedPicks.files.splice(Number(idx), 1);
    renderFeedPicks();
  });
  renderFeedPicks();
}
async function publishPost(tier, editingId = null) {
  try {
    const content = ($('feedText')?.value || '').trim();
    if (!content && !feedPicks.images.length && !feedPicks.files.length) {
      toast('写点什么或添加图片再发布吧', 'err');
      return;
    }
    if (feedPicks.files.some(f => !f.url) && !tier.files) {
      toast('当前凭证不支持在动态中附带文件', 'err');
      return;
    }
    const images = [];
    for (const f of feedPicks.images) {
      if (f.url) { images.push(f.url); continue; }
      const optimized = await optimizeImage(f.file);
      images.push(await api.uploadAvatar(optimized, state.user.id));
    }
    const files = [];
    for (const f of feedPicks.files) {
      if (f.url) { files.push({ name: f.name, url: f.url, size: f.size || 0 }); continue; }
      const uploaded = await api.upload(f.file, state.user.id);
      files.push({ name: uploaded.name || f.name, url: uploaded.url, size: uploaded.size || f.size });
    }
    const res = editingId
      ? await api.updatePost(state.user.id, editingId, content, images, files)
      : await api.createPost(state.user.id, content, images, files);
    if (!res?.ok) { toast(res?.error || '保存失败', 'err'); return; }
    closeMask('modalMask');
    toast(editingId ? '动态已更新' : '动态已发布', 'ok');
    await openFeed(true);
  } catch (err) { toast('保存失败：' + err.message, 'err'); }
}

async function deleteFeedPost(postId) {
  try {
    const res = await api.deletePost(state.user.id, postId);
    if (!res?.ok) { toast(res?.error || '删除失败', 'err'); return; }
    closeMask('modalMask');
    toast('动态已删除', 'ok');
    await openFeed(true);
  } catch (err) { toast('删除失败：' + err.message, 'err'); }
}

function updateDownloadBar() {
  const bar = $('downloadBar');
  if (!bar || !feedDownload.active) return;
  $('downloadBarName').textContent = feedDownload.name;
  const pct = feedDownload.total
    ? Math.min(100, Math.round(feedDownload.loaded / feedDownload.total * 100))
    : 0;
  $('downloadBarFill').style.width = `${pct}%`;
  $('downloadBarStatus').textContent = feedDownload.total
    ? `${formatBytes(feedDownload.loaded)} / ${formatBytes(feedDownload.total)} · ${pct}%`
    : `${formatBytes(feedDownload.loaded)} · ${pct || 0}%`;
}

function hideDownloadBar() {
  feedDownload.active = false;
  feedDownload.id = null;
  $('downloadBar').classList.add('hide');
}

async function startFeedDownload(file) {
  if (feedDownload.active) { toast('已有下载任务，请先等待完成或点击停止', 'err'); return false; }
  const name = file.name || 'download';
  const id = 'dl' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  feedDownload = { active: true, id, name, loaded: 0, total: file.size || 0, stopped: false };
  $('downloadBar').classList.remove('hide');
  updateDownloadBar();
  const desktop = window.kceDesktop;
  try {
    let res;
    if (desktop?.isElectron) {
      res = await desktop.startDownload(file.url, name, getDownloadDir(), id);
    } else {
      const controller = new AbortController();
      feedDownload.stop = () => controller.abort();
      const response = await fetch(file.url, { signal: controller.signal, mode: 'cors' });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const total = Number(response.headers.get('content-length') || 0) || file.size || 0;
      feedDownload.total = total;
      const reader = response.body?.getReader();
      const chunks = [];
      if (reader) {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          feedDownload.loaded += value.length;
          updateDownloadBar();
        }
      } else {
        const blob = await response.blob();
        chunks.push(new Uint8Array(await blob.arrayBuffer()));
        feedDownload.loaded = chunks[0].length;
      }
      const blob = new Blob(chunks, { type: response.headers.get('content-type') || 'application/octet-stream' });
      const objectUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = objectUrl;
      a.download = name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(objectUrl), 30000);
      res = { path: name };
    }
    if (res?.error) {
      if (!feedDownload.stopped) toast('下载失败：' + res.error, 'err');
      hideDownloadBar();
      return false;
    }
    if (res?.canceled || feedDownload.stopped) { hideDownloadBar(); return false; }
    hideDownloadBar();
    toast(`已下载到：${res.path || name}`, 'ok');
    return true;
  } catch (err) {
    if (!feedDownload.stopped && err.name !== 'AbortError') toast('下载失败：' + err.message, 'err');
    hideDownloadBar();
    return false;
  }
}

function bindFeedDownloadProgress() {
  const desktop = window.kceDesktop;
  if (!desktop?.onDownloadProgress) return;
  desktop.onDownloadProgress(({ downloadId, loaded, total }) => {
    if (!feedDownload.active || downloadId !== feedDownload.id) return;
    feedDownload.loaded = loaded;
    feedDownload.total = total || feedDownload.total;
    updateDownloadBar();
  });
}

function ledgerDay(iso) {
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? d.toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' }) : '';
}
function ledgerTime(iso) {
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }) : '';
}
function ledgerIcon(type) {
  if (type === 'redpacket_send' || type === 'redpacket_recv') return 'i-redpacket';
  if (type === 'shop') return 'i-shop';
  return 'i-coin';
}
async function openLedger(force = false) {
  if (!state.user || ledgerLoading) return;
  if (!force && ledgerLoaded) { renderLedger(); return; }
  ledgerLoading = true;
  $('ledgerList').innerHTML = '<div class="empty-hint">正在加载流水…</div>';
  try {
    ledgerRows = await api.getLedger(state.user.id);
    ledgerLoaded = true;
    renderLedger();
  } catch (err) {
    $('ledgerList').innerHTML = `<div class="ledger-empty">加载失败：${escapeHtml(err.message)}</div>`;
    toast('流水加载失败：' + err.message, 'err');
  } finally { ledgerLoading = false; }
}
function renderLedger() {
  const rows = Array.isArray(ledgerRows) ? ledgerRows : [];
  let income = 0, expense = 0;
  rows.forEach(r => {
    const n = Number(r.amount) || 0;
    if (n > 0) income += n; else expense += -n;
  });
  $('ledgerSummary').innerHTML = `
    <div><small>总收入</small><b class="ledger-amount in">+${income} P币</b></div>
    <div><small>总支出</small><b class="ledger-amount out">-${expense} P币</b></div>
    <div><small>记录条数</small><b>${rows.length} 条</b></div>`;
  if (!rows.length) {
    $('ledgerList').innerHTML = '<div class="ledger-empty">暂无流水记录。签到、发/领红包或购买商城物品后会显示在这里。</div>';
    return;
  }
  let lastDay = '';
  let html = '';
  rows.forEach(r => {
    const day = ledgerDay(r.createdAt);
    if (day !== lastDay) { html += `<div class="ledger-day">${escapeHtml(day)}</div>`; lastDay = day; }
    const amount = Number(r.amount) || 0;
    let detail = String(r.detail || '');
    if (r.type === 'shop') {
      const exp = r.expiresAt ? ` · 到期 ${ledgerDay(r.expiresAt)}` : ' · 永久有效';
      detail += ` · 购买 ${day}${exp}`;
    }
    if (r.type === 'redpacket_send' && r.meta?.refunded) detail += ' · 已退还';
    html += `<div class="ledger-row">
      <span class="ledger-icon"><svg class="ico"><use href="#${ledgerIcon(r.type)}"></use></svg></span>
      <span class="ledger-main"><b>${escapeHtml(String(r.title || ''))}</b><small>${escapeHtml(detail)} · ${escapeHtml(ledgerTime(r.createdAt))}</small></span>
      <span class="ledger-amount ${amount >= 0 ? 'in' : 'out'}">${amount >= 0 ? '+' : '-'}${Math.abs(amount)}</span>
    </div>`;
  });
  $('ledgerList').innerHTML = html;
}

function switchView(view) {
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  document.querySelectorAll('.rail-btn[data-view]').forEach(b => b.classList.toggle('active', b.dataset.view === view));
  ['chat', 'friends', 'notices', 'feed', 'moments', 'shop', 'ledger', 'bots', 'settings'].forEach(v => {
    const node = $(`view${v[0].toUpperCase()}${v.slice(1)}`);
    if (!node) return;
    node.classList.toggle('active', v === view);
    node.classList.toggle('hide', v !== view);
  });
  if (view === 'feed') void openFeed();
  if (view === 'bots') void openBots();
  if (view === 'moments') void openMoments();
  if (view === 'shop') void openShop();
  if (view === 'ledger') void openLedger();
}

/* ========================= 商店：气泡 / 头像框 ========================= */
// 商品预览样式类与 SQL 商品 id 对应；实际外观在 styles.css 定义 .bubble-sk-* / .avatar-frame-*
const SHOP_DEFAULT = { bubble: 'b_default', frame: 'f_default' };
// 内置目录兜底：RPC 请求期间或暂时不可用时也能立刻展示完整商品，不让页面停在空白/加载提示
const LOCAL_SHOP_CATALOG = [
  { id: 'b_default', kind: 'bubble', name: '默认气泡', sort: 0, price: 0 },
  { id: 'b_sakura', kind: 'bubble', name: '樱花粉', sort: 1, price: 30 },
  { id: 'b_mint', kind: 'bubble', name: '薄荷绿', sort: 2, price: 30 },
  { id: 'b_ocean', kind: 'bubble', name: '深海蓝', sort: 3, price: 50 },
  { id: 'b_starry', kind: 'bubble', name: '星空紫', sort: 4, price: 60 },
  { id: 'b_aurora', kind: 'bubble', name: '极光渐变', sort: 5, price: 100 },
  { id: 'b_gold', kind: 'bubble', name: '鎏金', sort: 6, price: 120 },
  { id: 'f_default', kind: 'frame', name: '默认', sort: 0, price: 0 },
  { id: 'f_leaf', kind: 'frame', name: '青叶', sort: 1, price: 30 },
  { id: 'f_flame', kind: 'frame', name: '燃烧', sort: 2, price: 40 },
  { id: 'f_neon', kind: 'frame', name: '霓虹', sort: 3, price: 60 },
  { id: 'f_star', kind: 'frame', name: '星辰', sort: 4, price: 80 },
  { id: 'f_crown', kind: 'frame', name: '皇冠', sort: 5, price: 120 },
  { id: 'f_rainbow', kind: 'frame', name: '虹彩', sort: 6, price: 100 }
];
let shopTab = 'bubble';
let shopCatalogCache = LOCAL_SHOP_CATALOG.slice();

function myOwned() {
  const p = state.profiles.get(state.user?.id) || state.profile || {};
  return Array.isArray(p.owned_items) ? p.owned_items : [];
}
function myEquip(kind) {
  const p = state.profiles.get(state.user?.id) || state.profile || {};
  const v = kind === 'bubble' ? p.equip_bubble : p.equip_frame;
  // 数据库默认存 'default'，商品 id 是 b_default/f_default，需归一化才能显示默认款「使用中」
  return (!v || v === 'default') ? SHOP_DEFAULT[kind] : v;
}

async function openShop() {
  if (!state.user) { openAuth(); return; }
  renderShop(); // 先用内置目录立即渲染，避免等待
  try {
    const remote = await api.shopCatalog();
    // 线上目录非空才覆盖内置目录，避免 RPC 异常时把商品清空
    if (Array.isArray(remote) && remote.length) shopCatalogCache = remote;
  } catch (err) { console.warn('商店商品加载失败，使用内置目录', err); }
  // 同时确保自己的资料（含已购/装备）是最新的
  try {
    const me = await api.fetchProfiles([state.user.id]);
    if (me?.[0]) state.profiles.set(state.user.id, { ...state.profiles.get(state.user.id), ...me[0] });
  } catch (_) {}
  renderShop();
  // 后台刷新钱包，完成后更新商店头部余额
  void loadWallet().then(() => {
    const head = $('shopCoinCount');
    if (head && $('viewShop') && !$('viewShop').classList.contains('hide')) {
      head.textContent = String(state.wallet?.pcoins ?? 0);
    }
  }).catch(() => {});
}

function renderShop() {
  const grid = $('shopGrid');
  if (!grid) return;
  const coins = state.wallet?.pcoins ?? 0;
  const head = $('shopCoinCount');
  if (head) head.textContent = String(coins);
  grid.querySelectorAll('[data-shop-tab]').forEach(() => {}); // noop, tabs are static
  document.querySelectorAll('[data-shop-tab]').forEach(b =>
    b.classList.toggle('active', b.dataset.shopTab === shopTab));

  const items = shopCatalogCache.filter(x => x.kind === shopTab);
  const owned = myOwned();
  const equipped = myEquip(shopTab);
  // 头像框预览用当前登录用户的真实头像（没有头像时由 avatarHtml 回退成首字）
  const me = state.profiles.get(state.user?.id) || state.profile || { id: state.user?.id, display_name: '我' };
  const myAvatar = avatarHtml(me, 'shop-avatar-face');
  if (!items.length) {
    grid.innerHTML = '<p class="shop-empty">商品加载中...</p>';
    return;
  }
  grid.innerHTML = items.map(item => {
    const isDefault = item.id === SHOP_DEFAULT[shopTab];
    const has = isDefault || owned.includes(item.id);
    const on = equipped === item.id;
    const preview = shopTab === 'bubble'
      ? `<span class="bubble-shop-preview bubble-sk-${item.id}">好看的冒泡</span>`
      : `<span class="avatar-shop-preview">${myAvatar}<span class="avatar-frame-${item.id}"></span></span>`;
    let btn;
    if (on) btn = '<button class="shop-item-btn" disabled>使用中</button>';
    else if (has) btn = `<button class="shop-item-btn" data-equip="${item.id}">装备</button>`;
    else btn = `<button class="shop-item-btn primary" data-buy="${item.id}">${item.price} P币 购买</button>`;
    return `<div class="shop-item ${on ? 'active' : ''}">
      <div class="shop-item-preview">${preview}</div>
      <div class="shop-item-name">${escapeHtml(item.name)}</div>
      ${btn}
    </div>`;
  }).join('');

  grid.querySelectorAll('[data-buy]').forEach(btn =>
    btn.addEventListener('click', () => void buyShopItem(btn.dataset.buy)));
  grid.querySelectorAll('[data-equip]').forEach(btn =>
    btn.addEventListener('click', () => void equipShopItem(btn.dataset.equip)));
}

// 本地立即把已购写进自己的资料（RPC 已确认成功），避免等 fetchProfiles 的网络往返
function addOwnedLocal(itemId) {
  const p = state.profiles.get(state.user?.id) || state.profile;
  if (!p || !p.id) return;
  const owned = Array.isArray(p.owned_items) ? p.owned_items : [];
  if (owned.includes(itemId)) return;
  const next = { ...p, owned_items: [...owned, itemId] };
  state.profiles.set(p.id, next);
  if (state.profile?.id === p.id) state.profile = next;
}
// 本地立即装备（RPC 已确认成功），无需等资料回拉
function setEquipLocal(kind, itemId) {
  const p = state.profiles.get(state.user?.id) || state.profile;
  if (!p || !p.id) return;
  const field = kind === 'bubble' ? 'equip_bubble' : 'equip_frame';
  const next = { ...p, [field]: itemId };
  state.profiles.set(p.id, next);
  if (state.profile?.id === p.id) state.profile = next;
}

async function buyShopItem(itemId) {
  const item = shopCatalogCache.find(x => x.id === itemId);
  if (!item) return;
  try {
    const res = await api.shopBuy(state.user.id, itemId);
    if (!res?.ok) { toast(res?.error || '购买失败', 'err'); return; }
    // 立即用 RPC 返回值更新本地状态并渲染，不再串行等 loadWallet/fetchProfiles
    if (!res.free && typeof res.pcoins === 'number' && state.wallet) {
      state.wallet = { ...state.wallet, pcoins: res.pcoins };
    }
    addOwnedLocal(itemId);
    toast(res.free ? '已拥有' : `购买成功，花费 ${res.paid} P币`, 'ok');
    renderShop(); // 按钮立刻从「购买」变「装备」
    renderMessages(true, true);
    // 后台静默校准余额（不阻塞 UI）：多端同时消费时以数据库为准
    void loadWallet().then(() => {
      const head = $('shopCoinCount');
      if (head && $('viewShop') && !$('viewShop').classList.contains('hide')) {
        head.textContent = String(state.wallet?.pcoins ?? 0);
      }
    }).catch(() => {});
  } catch (err) { toast('购买失败：' + err.message, 'err'); }
}

async function equipShopItem(itemId) {
  // 乐观更新：点击立即本地生效并渲染，不等网络往返
  const prev = myEquip(shopTab);
  if (prev === itemId) return; // 已在用，无需重复请求
  setEquipLocal(shopTab, itemId);
  toast('已装备', 'ok');
  renderShop();
  renderMessages(true, true); // 聊天里立刻看到新气泡/头像框
  try {
    const res = await api.shopEquip(state.user.id, itemId, shopTab);
    if (!res?.ok) {
      // 服务端拒绝（如未拥有）：回滚到原来的装扮
      setEquipLocal(shopTab, prev);
      renderShop();
      renderMessages(true, true);
      toast(res?.error || '装备失败', 'err');
    }
    // 成功：本地已生效，其它端由 Realtime 同步
  } catch (err) {
    // 网络异常：回滚
    setEquipLocal(shopTab, prev);
    renderShop();
    renderMessages(true, true);
    toast('装备失败：' + err.message, 'err');
  }
}

/* ===== 外观：明暗主题（跟随系统/浅色/深色） + 聊天背景 ===== */
const THEME_KEY = 'kce-theme';

// 明暗两态：浅色 / 深色
function resolveTheme(pref) {
  return pref === 'dark' ? 'dark' : 'light';
}
function getThemePref() {
  const v = localStorage.getItem(THEME_KEY);
  return v === 'dark' ? 'dark' : 'light';
}
function applyTheme(pref) {
  const mode = resolveTheme(pref);
  document.documentElement.dataset.theme = mode;
  // 顶栏快捷按钮：显示切换到另一态的图标
  const nextIcon = mode === 'dark' ? 'sun' : 'moon';
  const btn = $('themeBtn');
  if (btn) btn.innerHTML = `<svg class="ico"><use href="#i-${nextIcon}"></use></svg>`;
  // 同步设置里的卡片选中态
  document.querySelectorAll('[data-theme-mode]').forEach(card => {
    card.classList.toggle('active', card.dataset.themeMode === pref);
  });
  // 背景随明暗模式切换需重新应用（浅色/深色可分别设背景）
  applyChatBackground();
}
function setTheme(pref) {
  localStorage.setItem(THEME_KEY, pref);
  applyTheme(pref);
}

// —— 聊天背景 ——
const CHAT_BG_LIGHT_KEY = 'kce_chat_bg_light';
const CHAT_BG_DARK_KEY = 'kce_chat_bg_dark';
const CHAT_BG_SPLIT_KEY = 'kce_chat_bg_split';
const CHAT_BG_CUSTOM_KEY = 'kce_chat_bg_custom';
// 预设背景：id → CSS background 值（缩略图用同款全尺寸渲染）
const CHAT_BG_PRESETS = [
  { id: '', name: '无', css: '' },
  { id: 'huaxin', name: '花信', css: 'linear-gradient(135deg,#fde6f0 0%,#efe2fb 45%,#dceaf7 100%)' },
  { id: 'wanxia', name: '晚霞', css: 'linear-gradient(135deg,#ffd9c0 0%,#ffc0cb 50%,#e6b8e8 100%)' },
  { id: 'chaoxi', name: '潮汐', css: 'linear-gradient(135deg,#d4f0f5 0%,#bfe3f5 50%,#cdd6f7 100%)' },
  { id: 'jiguang', name: '极光', css: 'linear-gradient(135deg,#c9f5e0 0%,#bfe6f5 40%,#d8c9f7 100%)' },
  { id: 'liuguang', name: '流光', css: 'linear-gradient(120deg,#fde2ec 0%,#e8f7e0 50%,#dceaf7 100%)' },
  { id: 'wugang', name: '雾港', css: 'linear-gradient(160deg,#dfe8f0 0%,#c3d4e2 45%,#aebfd4 100%)' },
  { id: 'xingyun', name: '星云', css: 'radial-gradient(circle at 28% 30%,rgba(255,255,255,.85) 0 3px,transparent 4px),radial-gradient(circle at 72% 62%,rgba(255,255,255,.7) 0 2px,transparent 3px),linear-gradient(135deg,#d9d2f5 0%,#c2ccee 55%,#e6d7f2 100%)' },
  { id: 'yujin', name: '余烬', css: 'linear-gradient(135deg,#ffe8cc 0%,#ffcfa8 50%,#f5b8a0 100%)' },
  { id: 'shazhi', name: '砂纸', css: 'repeating-linear-gradient(45deg,rgba(130,130,130,.035) 0 2px,transparent 2px 4px),var(--main-bg)' }
];
function chatBgSplit() { return localStorage.getItem(CHAT_BG_SPLIT_KEY) === '1'; }
function chatBgKeyForMode(mode) {
  return chatBgSplit() ? (mode === 'dark' ? CHAT_BG_DARK_KEY : CHAT_BG_LIGHT_KEY) : CHAT_BG_LIGHT_KEY;
}
function readChatBgCustom() {
  try { const v = JSON.parse(localStorage.getItem(CHAT_BG_CUSTOM_KEY) || '[]'); return Array.isArray(v) ? v : []; } catch (_) { return []; }
}
function writeChatBgCustom(list) {
  try { localStorage.setItem(CHAT_BG_CUSTOM_KEY, JSON.stringify(list)); return true; } catch (_) { toast('本地空间不足，无法保存图片', 'err'); return false; }
}
// 删除一张自定义背景图：从本地列表移除；若正被浅色/深色引用则一并清除对应背景
function deleteCustomChatBg(id) {
  if (!id) return;
  const next = readChatBgCustom().filter(x => x.id !== id);
  if (!writeChatBgCustom(next)) return;
  const used = `custom:${id}`;
  [CHAT_BG_LIGHT_KEY, CHAT_BG_DARK_KEY].forEach(k => {
    if (localStorage.getItem(k) === used) localStorage.removeItem(k);
  });
  applyChatBackground();
  renderChatBgGrid();
  toast('图片已删除', 'ok');
}
// 把存储值（preset id 或 custom:<id>）解析成可用 CSS background
function resolveChatBg(value) {
  if (!value) return '';
  if (value.startsWith('custom:')) {
    const id = value.slice(7);
    const img = readChatBgCustom().find(x => x.id === id);
    return img ? `url("${img.data}") center/cover no-repeat` : '';
  }
  const preset = CHAT_BG_PRESETS.find(p => p.id === value);
  if (!preset) return '';
  if (preset.id === 'shazhi') {
    // 纹理类：用主题背景色打底（必须是 image 类型，用纯色渐变代替颜色值）
    let base = '#fff';
    try { base = (window.getComputedStyle ? window.getComputedStyle(document.documentElement).getPropertyValue('--main-bg').trim() : '') || '#fff'; } catch (_) {}
    return preset.css.replace(/var\(--main-bg\)/g, `linear-gradient(${base},${base})`);
  }
  return preset.css;
}
function applyChatBackground() {
  // 背景覆盖整个聊天主区域（消息、公告、输入区后面都能透出），而非仅消息列表
  const box = document.querySelector('.chat-main');
  if (!box) return;
  const value = localStorage.getItem(chatBgKeyForMode(resolveTheme(getThemePref()))) || '';
  const css = resolveChatBg(value);
  box.style.backgroundImage = css ? css.split(' center/cover')[0] : '';
  box.style.backgroundSize = css && css.includes('center/cover') ? 'cover' : '';
  // 焦点略偏上，人物主体在长聊天区里也能完整铺开
  box.style.backgroundPosition = 'center 30%';
  box.style.backgroundRepeat = 'no-repeat';
  box.classList.toggle('has-chat-bg', !!css);
}
function setChatBg(value) {
  const key = chatBgKeyForMode(resolveTheme(getThemePref()));
  if (value) localStorage.setItem(key, value); else localStorage.removeItem(key);
  // 不分开设置时，两个模式共用；分开时只写当前模式
  if (!chatBgSplit()) {
    const other = key === CHAT_BG_LIGHT_KEY ? CHAT_BG_DARK_KEY : CHAT_BG_LIGHT_KEY;
    if (value) localStorage.setItem(other, value); else localStorage.removeItem(other);
  }
  applyChatBackground();
  renderChatBgGrid();
}
function renderChatBgGrid() {
  const grid = $('chatBgGrid');
  if (!grid) return;
  const key = chatBgKeyForMode(resolveTheme(getThemePref()));
  const current = localStorage.getItem(key) || '';
  const custom = readChatBgCustom();
  const cards = CHAT_BG_PRESETS.map(p => {
    const thumb = p.id ? (p.css.includes('var(--main-bg)') ? resolveChatBg(p.id) : p.css) : 'var(--main-bg)';
    const active = current === p.id;
    return `<button class="bg-card${active ? ' active' : ''}" type="button" data-bg="${p.id}" title="${p.name}">
      <span class="bg-card-thumb" style="background:${thumb}"><span class="bg-card-name">${p.name}</span></span>
    </button>`;
  }).join('');
  const customCards = custom.map(img => {
    const val = `custom:${img.id}`;
    const active = current === val;
    return `<button class="bg-card${active ? ' active' : ''}" type="button" data-bg="${val}" title="我的图片">
      <span class="bg-card-thumb" style="background:url('${img.data}') center/cover no-repeat">
        <span class="bg-card-name">我的图片</span>
        <span class="bg-card-del" data-del="${img.id}" title="删除这张图片"><svg class="ico"><use href="#i-trash"></use></svg></span>
      </span>
    </button>`;
  }).join('');
  const uploadCard = `<label class="bg-card bg-upload" title="上传图片">
    <span class="bg-card-thumb"><svg class="ico"><use href="#i-upload"></use></svg><span class="bg-card-name">上传图片</span></span>
    <input type="file" id="chatBgFile" accept="image/*" hidden>
  </label>`;
  grid.innerHTML = cards + customCards + uploadCard;
}
function renderAppearance() {
  // 三卡片选中态
  const pref = getThemePref();
  document.querySelectorAll('[data-theme-mode]').forEach(card => card.classList.toggle('active', card.dataset.themeMode === pref));
  // 背景开关与作用域提示
  const split = chatBgSplit();
  const toggle = $('bgSplitToggle');
  if (toggle) toggle.checked = split;
  const scopeHint = $('bgScopeHint');
  if (scopeHint) {
    scopeHint.classList.toggle('hide', !split);
    const scopeName = $('bgScopeName');
    if (scopeName) scopeName.textContent = resolveTheme(getThemePref()) === 'dark' ? '深色' : '浅色';
  }
  renderChatBgGrid();
}

function updateSearchCount() {
  const count = state.msgSearch ? state.messages.filter(m => decodeContent(m.content).text.toLowerCase().includes(state.msgSearch.toLowerCase())).length : 0;
  $('msgSearchCount').textContent = state.msgSearch ? `${count} 条结果` : '';
}

// 长时间保持登录也会定期清理过期文件（内部每小时节流，未登录时不执行）
setInterval(() => { if (state.user) void maybeCleanupExpiredFiles(); }, 60 * 60 * 1000);
// 每分钟检查北京时间是否跨天，跨天自动刷新签到状态与每日文件额度
setInterval(() => { void refreshWalletIfNewDay(); }, 60 * 1000);
setInterval(updateComposerMute, 30 * 1000); // 禁言到期后自动恢复输入栏

// 机器人没有登录会话，靠 API 心跳（profiles.last_seen）判断在线状态
async function refreshBotPresence() {
  const ids = [...state.profiles.keys()].filter(id => isBotProfile(state.profiles.get(id)));
  if (!ids.length || !state.user) return;
  try {
    const list = await api.fetchProfiles(ids);
    list.forEach(p => state.profiles.set(p.id, { ...(state.profiles.get(p.id) || {}), ...p }));
    if (profileCardId && ids.includes(profileCardId)) renderProfileCard(profileCardId);
    if (state.activeRoomId) renderAside();
  } catch (_) { /* 心跳刷新失败不影响聊天 */ }
}
setInterval(refreshBotPresence, 10 * 1000);
// 每秒刷新下载冷却倒计时（无冷却的按钮会被跳过，开销极小）
setInterval(() => { updateDownloadButtons(); }, 1000);

init();
