// Supabase 数据访问层：用户名 + 密码登录，实时能力由 app.js 的 Realtime Channel 承担，无轮询。
import { CONFIG, STORAGE } from './config.js';

const { createClient } = window.supabase;
export const supabase = createClient(CONFIG.url, CONFIG.key, {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  realtime: { params: { eventsPerSecond: 20 } }
});

function ok(res) {
  if (res.error) throw res.error;
  return res.data;
}

const SESSION_KEY = 'kce_chat_user_id';
const META_KEY = 'kce_chat_user_meta';
const PROFILE_CACHE_KEY = 'kce_chat_profile_cache';
const PROFILE_COLUMNS_BASE = 'id,username,display_name,avatar_url,bio,created_at,last_seen,owned_items,equip_bubble,equip_frame';
const PROFILE_COLUMNS = PROFILE_COLUMNS_BASE + ',home_title,home_status,home_tagline,home_location,home_birthday,home_cover,home_cover_url,home_interests,presence_status,presence_text';
// 个人主页增量列未执行时自动退回基础列，避免整个资料查询失败
async function profileQuery(build) {
  let res = await build(PROFILE_COLUMNS);
  if (res.error && /home_title|home_status|home_tagline|home_location|home_birthday|home_cover|home_cover_url|home_interests|presence_status|presence_text|does not exist/i.test(res.error.message || '')) {
    res = await build(PROFILE_COLUMNS_BASE);
  }
  return res;
}

function withPasswordFlag(profile, hasPassword) {
  return profile ? { ...profile, has_password: !!hasPassword } : profile;
}
function cachePasswordFlag(profile, hasPassword) {
  if (!profile?.id) return;
  localStorage.setItem(META_KEY, JSON.stringify({ id: profile.id, has_password: !!hasPassword }));
}
// 缓存完整资料：启动时不依赖网络即可判断"已登录"，直接进聊天页
function cacheProfile(profile) {
  if (!profile?.id) return;
  try { localStorage.setItem(PROFILE_CACHE_KEY, JSON.stringify(profile)); } catch (_) {}
}

export const api = {
  // ---------- 用户名 + 密码登录（本地会话，无 Supabase Auth） ----------
  async login(username, displayName, avatarUrl, password) {
    const name = String(username || '').trim();
    if (!name) throw new Error('请输入用户名');
    if (name.length > 32) throw new Error('用户名不能超过 32 个字符');
    if (!password || String(password).length < 4) throw new Error('密码至少 4 位');

    const { data, error } = await supabase.rpc('kce_login', {
      p_username: name,
      p_password: password || null,
      p_display_name: displayName || null,
      p_avatar_url: avatarUrl || null
    });
    if (error) throw error;
    if (!data?.ok) throw new Error(data?.error || '登录失败');
    localStorage.setItem(SESSION_KEY, data.profile.id);
    cachePasswordFlag(data.profile, data.has_password);
    const profile = withPasswordFlag(data.profile, data.has_password);
    cacheProfile(profile);
    return profile;
  },

  async findByUsername(username) {
    const name = String(username || '').trim();
    if (!name) return null;
    const { data, error } = await supabase.from('profiles')
      .select('id,username').eq('username', name).maybeSingle();
    if (error) throw error;
    return data;
  },

  // 登录只验证已有账号，不会自动创建
  async signIn(username, password) {
    const existing = await this.findByUsername(username);
    if (!existing) throw new Error('账号不存在，请先注册');
    return this.login(username, null, null, password);
  },

  // 注册只创建新账号，已存在则要求登录
  async register(username, password, displayName, avatarUrl) {
    const existing = await this.findByUsername(username);
    if (existing) throw new Error('用户名已存在，请直接登录');
    return this.login(username, displayName, avatarUrl, password);
  },

  async setPassword(userId, currentPassword, newPassword) {
    if (!newPassword || String(newPassword).length < 4) throw new Error('新密码至少 4 位');
    if (!currentPassword) throw new Error('请输入当前密码');
    const { data, error } = await supabase.rpc('kce_set_password', {
      p_user_id: userId,
      p_current: currentPassword || null,
      p_new: newPassword || null
    });
    if (error) throw error;
    if (!data?.ok) throw new Error(data?.error || '保存密码失败');
    cachePasswordFlag(data.profile, data.has_password);
    const profile = withPasswordFlag(data.profile, data.has_password);
    cacheProfile(profile);
    return profile;
  },

  // 同步读取本地会话，用于启动页立即跳转，无需等网络
  cachedSession() {
    const id = localStorage.getItem(SESSION_KEY);
    if (!id) return null;
    try {
      const cached = JSON.parse(localStorage.getItem(PROFILE_CACHE_KEY) || 'null');
      if (cached?.id === id) return cached;
    } catch (_) {}
    return null;
  },

  async restoreSession() {
    const id = localStorage.getItem(SESSION_KEY);
    if (!id) {
      try { localStorage.removeItem(PROFILE_CACHE_KEY); } catch (_) {}
      return null;
    }
    const { data, error } = await supabase.from('profiles')
      .select(PROFILE_COLUMNS).eq('id', id).maybeSingle();
    if (error) {
      // 网络异常时回退到本地缓存资料，避免把已登录用户踢回登录页
      const cached = this.cachedSession();
      if (cached) return { ...cached, offline: true };
      throw error;
    }
    if (!data) {
      // 账号已失效：清理本地会话，停留在登录页
      localStorage.removeItem(SESSION_KEY);
      localStorage.removeItem(META_KEY);
      try { localStorage.removeItem(PROFILE_CACHE_KEY); } catch (_) {}
      return null;
    }
    let cached = {};
    try { cached = JSON.parse(localStorage.getItem(META_KEY) || '{}'); } catch (_) {}
    const profile = withPasswordFlag(data, cached.id === id ? cached.has_password : false);
    cacheProfile(profile);
    return profile;
  },

  signOut() {
    localStorage.removeItem(SESSION_KEY);
    localStorage.removeItem(META_KEY);
    try { localStorage.removeItem(PROFILE_CACHE_KEY); } catch (_) {}
    return Promise.resolve();
  },

  // ---------- 初始化检测 ----------
  // ---------- 用户资料 ----------
  getProfile: async (id) => {
    const { data, error } = await profileQuery(cols => supabase.from('profiles')
      .select(cols).eq('id', id).maybeSingle());
    if (error) throw error;
    let cached = {};
    try { cached = JSON.parse(localStorage.getItem(META_KEY) || '{}'); } catch (_) {}
    return withPasswordFlag(data, cached.id === id ? cached.has_password : false);
  },
  updateProfile: async (id, patch) => {
    const { data, error } = await supabase.rpc('kce_update_profile', {
      p_user_id: id,
      p_display_name: patch.display_name ?? null,
      p_avatar_url: patch.avatar_url ?? null,
      p_bio: patch.bio ?? null
    });
    if (error) throw error;
    if (!data?.ok) throw new Error(data?.error || '资料保存失败');
    cachePasswordFlag(data.profile, data.has_password);
    const profile = withPasswordFlag(data.profile, data.has_password);
    cacheProfile(profile);
    return profile;
  },
  updateProfileHome: async (id, home, presenceStatus, presenceText) => {
    const { data, error } = await supabase.rpc('kce_update_profile_home', {
      p_user: id,
      p_home: home || {},
      p_presence_status: presenceStatus ?? null,
      p_presence_text: presenceText ?? null
    });
    if (error) {
      if (/does not exist|function|p_home/i.test(error.message || '')) {
        throw new Error('个人主页功能暂未启用，请稍后重试');
      }
      throw error;
    }
    if (!data?.ok) throw new Error(data?.error || '个人主页保存失败');
    const profile = withPasswordFlag(data.profile, false);
    cacheProfile(profile);
    return profile;
  },
  fetchAllProfiles: async () => ok(await profileQuery(cols => supabase.from('profiles')
    .select(cols)
    .order('created_at', { ascending: true }).limit(500))),
  fetchProfiles: async (ids) => {
    const unique = [...new Set(ids.filter(Boolean))];
    if (!unique.length) return [];
    return ok(await profileQuery(cols => supabase.from('profiles').select(cols).in('id', unique)));
  },
  searchProfiles: async (text) => ok(await supabase.from('profiles')
    .select('id,username,display_name,avatar_url')
    .or(`username.ilike.%${text}%,display_name.ilike.%${text}%`)
    .limit(10)),

  // ---------- 会话 ----------
  async fetchRooms(userId) {
    const mine = ok(await supabase.from('chat_rooms').select('*').contains('members', [userId]).order('created_at', { ascending: true }));
    const lobby = ok(await supabase.from('chat_rooms').select('*').eq('kind', 'lobby').limit(5));
    const map = new Map();
    [...mine, ...lobby].forEach(r => map.set(r.id, r));
    return [...map.values()].sort((a, b) => (a.kind === 'lobby' ? -1 : b.kind === 'lobby' ? 1 : a.created_at.localeCompare(b.created_at)));
  },
  createRoom: async (userId, { kind, name, members = [] }) => ok(await supabase.from('chat_rooms').insert({
    kind, name, members: [...new Set([userId, ...members])], created_by: userId
  }).select().single()),
  findDm: async (userId, peerId) => ok(await supabase.from('chat_rooms').select('*')
    .eq('kind', 'dm').contains('members', [userId]).contains('members', [peerId]).limit(1)),
  // 一次往返完成“查或建”；旧版 SQL 缺 RPC 时自动回退到原路径
  async openDm(userId, peerId, name) {
    const { data, error } = await supabase.rpc('kce_open_dm', {
      p_me: userId, p_peer: peerId, p_name: name || null
    });
    if (!error && data?.ok) return data.room;
    const missing = !!error && (error.code === 'PGRST202' || /does not exist|not found/i.test(error.message || ''));
    if (error && !missing) throw error;
    if (!missing && data?.ok === false) throw new Error(data.error || '发起私聊失败');
    const rows = await this.findDm(userId, peerId);
    if (rows[0]) return rows[0];
    return ok(await supabase.from('chat_rooms').insert({
      kind: 'dm', name: name || '私聊', members: [userId, peerId], created_by: userId
    }).select().single());
  },
  async dedupeDms(userId) {
    const { data, error } = await supabase.rpc('kce_dedupe_dms', { p_user: userId });
    if (error) {
      if (error.code === 'PGRST202' || /does not exist|not found/i.test(error.message || '')) {
        return { ok: false, merged: 0 };
      }
      throw error;
    }
    return data || { ok: false, merged: 0 };
  },
  updateRoom: async (id, patch) => ok(await supabase.from('chat_rooms').update(patch).eq('id', id).select().single()),
  // 群主更新群资料（名称/头像）；RPC 缺失时回退到普通更新
  async ownerUpdateRoom(userId, roomId, patch) {
    const { data, error } = await supabase.rpc('kce_owner_update_room', {
      p_user: userId, p_room: roomId,
      p_name: patch.name ?? null, p_avatar_url: patch.avatar_url ?? null
    });
    if (!error && data?.ok) return data;
    if (error && (error.code === 'PGRST202' || /does not exist|not found/i.test(error.message || ''))) {
      return ok(await supabase.from('chat_rooms').update({
        ...(patch.name != null ? { name: patch.name } : {}),
        ...(patch.avatar_url != null ? { avatar_url: patch.avatar_url } : {})
      }).eq('id', roomId));
    }
    if (error) throw error;
    throw new Error(data?.error || '修改群资料失败');
  },
  // 群主设置群公告（覆盖式）
  async ownerSetNotice(userId, roomId, content) {
    const { data, error } = await supabase.rpc('kce_owner_set_notice', {
      p_user: userId, p_room: roomId, p_content: content || ''
    });
    if (error) throw error;
    if (data?.ok === false) throw new Error(data.error || '设置公告失败');
    return data;
  },
  // 群成员操作：退出 / 踢人 / 拉人。RPC 原子化完成成员变更 + 系统提示落库。
  // 未部署 RPC 的旧库回退到直接更新 members/admins（此时无系统提示，但成员操作可用）。
  async groupMemberAction(userId, roomId, action, target, value) {
    const args = { p_user: userId, p_room: roomId, p_action: action, p_target: target };
    // 只有设置头衔/禁言才传 p_value，避免旧库上的 4 参数 RPC 被多传参打断
    if (value !== undefined && value !== null) args.p_value = String(value);
    const { data, error } = await supabase.rpc('kce_group_member_action', args);
    if (!error && data?.ok) return data;
    if (error && (error.code === 'PGRST202' || /does not exist|not found|function|p_value/i.test(error.message || ''))) {
      if (action === 'set_title' || action === 'mute') {
        throw new Error('该功能暂不可用，请稍后重试');
      }
      const room = ok(await supabase.from('chat_rooms').select('members,admins').eq('id', roomId).single());
      let members = [...(room.members || [])];
      let admins = [...(room.admins || [])];
      if (action === 'leave' || action === 'kick') {
        members = members.filter(m => m !== target);
        admins = admins.filter(a => a !== target); // 退出/踢出都清除管理员身份
      } else if (action === 'invite') {
        if (!members.includes(target)) members.push(target);
      }
      const updated = ok(await supabase.from('chat_rooms').update({ members, admins }).eq('id', roomId).select().single());
      return { ok: true, members, admins, notice: null, messageId: null, fallback: true };
    }
    if (error) throw error;
    throw new Error(data?.error || '成员操作失败');
  },
  leaveRoom: async (id, userId) => {
    const room = ok(await supabase.from('chat_rooms').select('members').eq('id', id).single());
    return ok(await supabase.from('chat_rooms').update({ members: room.members.filter(m => m !== userId) }).eq('id', id).select().single());
  },
  // 解散群聊：RPC 校验群主身份并删除房间（消息/公告级联清理，成员全部退出）
  async dissolveGroup(userId, roomId) {
    const { data, error } = await supabase.rpc('kce_dissolve_group', {
      p_user: userId, p_room: roomId
    });
    if (error) throw error;
    if (data?.ok === false) throw new Error(data.error || '解散群聊失败');
    return data;
  },

  // ---------- 消息 ----------
  fetchMessages: async (roomId, limit = CONFIG.pageSize) => (ok(await supabase.from('chat_messages')
    .select('*').eq('room_id', roomId).order('created_at', { ascending: false }).limit(limit))).reverse(),
  // 一次查询取多个会话的最新消息，避免逐会话请求拖慢首屏
  fetchLastMessages: async (roomIds) => {
    const ids = [...new Set(roomIds.filter(Boolean))];
    if (!ids.length) return [];
    const rows = ok(await supabase.from('chat_messages')
      .select('*').in('room_id', ids).order('created_at', { ascending: false }).limit(500));
    const latest = new Map();
    rows.forEach(r => { if (!latest.has(r.room_id)) latest.set(r.room_id, r); });
    return [...latest.entries()].map(([room_id, row]) => ({ room_id, row }));
  },
  // 时间交给数据库 now() 生成，避免各客户端时钟不一致造成消息排序错乱
  sendMessage: async (row) => {
    const { created_at, ...payload } = row;
    let res = await supabase.from('chat_messages').insert(payload).select().single();
    // 未执行 mentions.sql 时自动退回普通消息，不阻断发送
    if (res.error && /mentions/i.test(res.error.message || '')) {
      const retry = { ...payload };
      delete retry.mentions;
      res = await supabase.from('chat_messages').insert(retry).select().single();
    }
    return ok(res);
  },
  deleteMessage: async (id) => ok(await supabase.from('chat_messages').delete().eq('id', id)),
  // 撤回：先插入系统提示行（刷新后仍在），再删除原消息；两条 Realtime 事件各自驱动其它客户端
  // 返回标准 { data, error }，不抛异常，调用方直接用 .error 判断
  recallMessage: async (row, originalId, fileUrl) => {
    const ins = await supabase.from('chat_messages').insert(row).select().single();
    if (ins.error) return { data: null, error: ins.error };
    const del = await supabase.from('chat_messages').delete().eq('id', originalId);
    if (del.error) return { data: ins.data, error: del.error };
    // 消息行已删除，过期清理任务不会再看到它，所以这里必须同步删除对象存储里的文件
    if (fileUrl) {
      try { await api.deleteStoredFile(fileUrl); }
      catch (err) { console.warn('撤回后删除存储文件失败', err); }
    }
    return { data: ins.data, error: null };
  },

  // ---------- 好友 ----------
  fetchFriends: async (userId) => ok(await supabase.from('chat_friends').select('*')
    .or(`user_id.eq.${userId},friend_id.eq.${userId}`).order('created_at', { ascending: false })),
  fetchRequests: async (userId) => ok(await supabase.from('chat_friend_requests').select('*')
    .or(`from_user.eq.${userId},to_user.eq.${userId}`).order('created_at', { ascending: false })),
  sendFriendRequest: async (from, to) => ok(await supabase.from('chat_friend_requests').insert({ from_user: from, to_user: to }).select().single()),
  async acceptRequest(id, from, to) {
    const { data, error } = await supabase.rpc('kce_accept_request', { p_id: id, p_from: from, p_to: to });
    if (!error && data?.ok) return data.request;
    const missing = !!error && (error.code === 'PGRST202' || /does not exist|not found/i.test(error.message || ''));
    if (error && !missing) throw error;
    if (!missing && data?.ok === false) throw new Error(data.error || '接受申请失败');
    const res = await supabase.from('chat_friend_requests').update({ status: 'accepted' }).eq('id', id).select().single();
    if (res.error) throw res.error;
    await supabase.from('chat_friends').upsert({ user_id: from, friend_id: to }, { onConflict: 'user_id,friend_id' });
    return res.data;
  },
  rejectRequest: async (id) => ok(await supabase.from('chat_friend_requests').update({ status: 'rejected' }).eq('id', id).select().single()),
  // 删除好友：同时删除双方私聊房间（消息级联清除）；旧版 SQL 自动回退
  async removeFriend(a, b) {
    const { data, error } = await supabase.rpc('kce_remove_friend', { p_me: a, p_peer: b });
    if (!error && data?.ok) return data;
    const missing = !!error && (error.code === 'PGRST202' || /does not exist|not found/i.test(error.message || ''));
    if (error && !missing) throw error;

    const [first, second, rooms] = await Promise.all([
      supabase.from('chat_friends').delete().eq('user_id', a).eq('friend_id', b),
      supabase.from('chat_friends').delete().eq('user_id', b).eq('friend_id', a),
      supabase.from('chat_rooms').select('id')
        .eq('kind', 'dm').contains('members', [a]).contains('members', [b])
    ]);
    if (first.error) throw first.error;
    if (second.error) throw second.error;
    if (rooms.error) throw rooms.error;
    const ids = (rooms.data || []).map(r => r.id);
    if (ids.length) {
      const gone = await supabase.from('chat_rooms').delete().in('id', ids);
      if (gone.error) throw gone.error;
    }
    return { data: [first.data, second.data], error: null };
  },

  // ---------- 公告 ----------
  async fetchNotices() {
    const [global, room] = await Promise.all([
      supabase.from('global_notices').select('*').order('created_at', { ascending: false }).limit(30),
      supabase.from('chat_notices').select('*').order('created_at', { ascending: false }).limit(30)
    ]);
    if (global.error) throw global.error;
    if (room.error) throw room.error;
    return [...global.data, ...room.data].sort((a, b) => b.created_at.localeCompare(a.created_at));
  },

  // 清理过期文件/图片（文件 24h、图片 7d），由客户端节流调用
  async cleanupExpiredFiles() {
    // S3 模式：RPC 无法直接删对象存储，先由 Worker 删除真实文件，
    // 再让 RPC 清空消息里的 file_url（S3 URL 不含 /chat-images/，RPC 不会误删 Supabase 对象）
    if (this.s3Enabled()) {
      try {
        const fileCut = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
        const imageCut = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();
        const [{ data: oldFiles }, { data: oldImages }] = await Promise.all([
          supabase.from('chat_messages').select('file_url')
            .eq('kind', 'file').not('file_url', 'is', null)
            .lt('created_at', fileCut).limit(200),
          supabase.from('chat_messages').select('file_url')
            .eq('kind', 'image').not('file_url', 'is', null)
            .lt('created_at', imageCut).limit(200)
        ]);
        const urls = [...(oldFiles || []), ...(oldImages || [])];
        for (const row of urls) {
          if (row.file_url) await this.deleteStoredFile(row.file_url);
        }
      } catch (err) { console.warn('S3 过期文件删除失败', err); }
    }
    const { data, error } = await supabase.rpc('kce_cleanup_expired_files');
    if (error) {
      // RPC 尚未部署时静默跳过，不影响主流程
      if (error.code === 'PGRST202' || /does not exist|not found/i.test(error.message || '')) return { ok: true, files: 0, images: 0 };
      throw error;
    }
    return data || { ok: true, files: 0, images: 0 };
  },

  // ---------- 文件传输凭证 / P币 ----------
  // RPC 未部署时返回 null / 放行，保证旧库仍可正常发文件
  async getWallet(userId) {
    const { data, error } = await supabase.rpc('kce_get_wallet', { p_user: userId });
    if (error) {
      if (error.code === 'PGRST202' || /does not exist|not found/i.test(error.message || '')) return null;
      throw error;
    }
    return data;
  },
  async signin(userId) {
    const { data, error } = await supabase.rpc('kce_signin', { p_user: userId });
    if (error) throw error;
    return data || { ok: false, error: '签到失败' };
  },
  async buyTier(userId, tier) {
    const { data, error } = await supabase.rpc('kce_buy_tier', { p_user: userId, p_tier: tier });
    if (error) throw error;
    return data || { ok: false, error: '购买失败' };
  },
  async consumeQuota(userId, size) {
    const { data, error } = await supabase.rpc('kce_consume_quota', { p_user: userId, p_size: size });
    if (error) {
      if (error.code === 'PGRST202' || /does not exist|not found/i.test(error.message || '')) return { ok: true, skipped: true };
      throw error;
    }
    return data || { ok: true };
  },
  async refundQuota(userId, size) {
    try { await supabase.rpc('kce_refund_quota', { p_user: userId, p_size: size }); } catch (_) {}
  },
  // ---------- P币红包 ----------
  // 发送/领取/过期退款全部在数据库 RPC 里原子完成，客户端只传参数。
  async sendRedpacket({ userId, roomId, total, count, blessing, mode, messageId }) {
    const { data, error } = await supabase.rpc('kce_send_redpacket', {
      p_sender: userId,
      p_room: roomId,
      p_total: total,
      p_count: count,
      p_blessing: blessing || '',
      p_mode: mode || 'random',
      p_message_id: messageId || null
    });
    if (error) {
      if (error.code === 'PGRST202' || /does not exist|not found/i.test(error.message || '')) {
        return { ok: false, error: '红包功能暂不可用，请稍后重试' };
      }
      throw error;
    }
    return data || { ok: false, error: '发红包失败' };
  },
  async claimRedpacket(userId, packetId) {
    const { data, error } = await supabase.rpc('kce_claim_redpacket', {
      p_user: userId, p_packet: packetId
    });
    if (error) {
      if (error.code === 'PGRST202' || /does not exist|not found/i.test(error.message || '')) {
        return { ok: false, error: '红包功能暂不可用，请稍后重试' };
      }
      throw error;
    }
    return data || { ok: false, error: '领取失败' };
  },
  async getRedpackets(userId, packetIds) {
    const ids = [...new Set((packetIds || []).filter(Boolean))];
    if (!ids.length) return [];
    const { data, error } = await supabase.rpc('kce_get_redpackets', {
      p_user: userId || null, p_ids: ids
    });
    if (error) {
      if (error.code === 'PGRST202' || /does not exist|not found/i.test(error.message || '')) return [];
      throw error;
    }
    return Array.isArray(data) ? data : [];
  },

  // 火花图谱：统计与每个好友的私聊消息数；RPC 未部署时返回空数组
  async getSparkStats(userId) {
    const { data, error } = await supabase.rpc('kce_spark_stats', { p_user: userId });
    if (error) {
      if (error.code === 'PGRST202' || /does not exist|not found/i.test(error.message || '')) return [];
      throw error;
    }
    return Array.isArray(data) ? data : [];
  },

  // ---------- 商店：气泡 / 头像框 ----------
  async shopCatalog() {
    const { data, error } = await supabase.rpc('kce_shop_catalog');
    if (error) {
      if (error.code === 'PGRST202' || /does not exist|not found/i.test(error.message || '')) return [];
      throw error;
    }
    return Array.isArray(data) ? data : [];
  },
  async shopBuy(userId, itemId) {
    const { data, error } = await supabase.rpc('kce_shop_buy', { p_user: userId, p_item: itemId });
    if (error) {
      if (error.code === 'PGRST202' || /does not exist|not found/i.test(error.message || '')) {
        return { ok: false, error: '商店暂不可用，请稍后重试' };
      }
      throw error;
    }
    return data || { ok: false, error: '购买失败' };
  },
  async listBots(ownerId) {
    const { data, error } = await supabase.rpc('kce_list_bots', { p_owner: ownerId });
    if (error) {
      if (error.code === 'PGRST202' || /does not exist|not found/i.test(error.message || '')) return [];
      throw error;
    }
    return Array.isArray(data) ? data : [];
  },
  async createBot(ownerId, name, roomIds) {
    const { data, error } = await supabase.rpc('kce_create_bot', {
      p_owner: ownerId, p_name: name, p_room_ids: roomIds || []
    });
    if (error) throw error;
    return data || { ok: false, error: '创建失败' };
  },
  async deleteBot(ownerId, botId) {
    const { data, error } = await supabase.rpc('kce_delete_bot', { p_owner: ownerId, p_bot: botId });
    if (error) throw error;
    return data || { ok: false, error: '删除失败' };
  },
  async createPost(userId, content, images, files) {
    const { data, error } = await supabase.rpc('kce_create_post', {
      p_user: userId,
      p_content: content,
      p_images: images || [],
      p_files: files || []
    });
    if (error) {
      if (error.code === 'PGRST202' || /does not exist|not found/i.test(error.message || '')) {
        return { ok: false, error: '动态大厅暂不可用，请稍后重试' };
      }
      throw error;
    }
    return data || { ok: false, error: '发布失败' };
  },
  async updatePost(userId, postId, content, images, files) {
    const { data, error } = await supabase.rpc('kce_update_post', {
      p_user: userId, p_post: postId, p_content: content,
      p_images: images || [], p_files: files || []
    });
    if (error) {
      if (error.code === 'PGRST202' || /does not exist|not found/i.test(error.message || '')) {
        return { ok: false, error: '动态暂不可修改，请稍后重试' };
      }
      throw error;
    }
    return data || { ok: false, error: '修改失败' };
  },
  async deletePost(userId, postId) {
    const { data, error } = await supabase.rpc('kce_delete_post', { p_user: userId, p_post: postId });
    if (error) {
      if (error.code === 'PGRST202' || /does not exist|not found/i.test(error.message || '')) {
        return { ok: false, error: '动态暂不可删除，请稍后重试' };
      }
      throw error;
    }
    return data || { ok: false, error: '删除失败' };
  },
  async listUserPosts(userId, limit = 20, viewer = null) {
    const { data, error } = await supabase.rpc('kce_list_user_posts', { p_user: userId, p_limit: limit, p_viewer: viewer });
    if (error) {
      if (error.code === 'PGRST202' || /does not exist|not found/i.test(error.message || '')) return [];
      throw error;
    }
    return Array.isArray(data) ? data : [];
  },
  async listPosts(limit = 30, viewer = null) {
    const { data, error } = await supabase.rpc('kce_list_posts', { p_limit: limit, p_viewer: viewer });
    if (error) {
      if (error.code === 'PGRST202' || /does not exist|not found/i.test(error.message || '')) return [];
      throw error;
    }
    return Array.isArray(data) ? data : [];
  },
  async togglePostLike(userId, postId) {
    const { data, error } = await supabase.rpc('kce_toggle_post_like', { p_user: userId, p_post: postId });
    if (error) throw error;
    return data || { ok: false, error: '点赞失败' };
  },
  async listPostComments(postId, viewerId = null) {
    const { data, error } = await supabase.rpc('kce_list_post_comments', { p_post: postId, p_viewer: viewerId });
    if (error) throw error;
    return Array.isArray(data) ? data : [];
  },
  async addPostComment(userId, postId, content, parentId = null) {
    const { data, error } = await supabase.rpc('kce_add_post_comment', {
      p_user: userId, p_post: postId, p_content: content, p_parent: parentId
    });
    if (error) throw error;
    return data || { ok: false, error: '评论失败' };
  },
  async deletePostComment(userId, commentId) {
    const { data, error } = await supabase.rpc('kce_delete_post_comment', { p_user: userId, p_comment: commentId });
    if (error) throw error;
    return data || { ok: false, error: '删除失败' };
  },
  async toggleCommentLike(userId, commentId) {
    const { data, error } = await supabase.rpc('kce_toggle_comment_like', { p_user: userId, p_comment: commentId });
    if (error) throw error;
    return data || { ok: false, error: '点赞失败' };
  },
  async getLedger(userId, limit = 300) {
    const { data, error } = await supabase.rpc('kce_get_ledger', {
      p_user: userId, p_limit: limit
    });
    if (error) {
      if (error.code === 'PGRST202' || /does not exist|not found/i.test(error.message || '')) return [];
      throw error;
    }
    return Array.isArray(data) ? data : [];
  },
  async shopEquip(userId, itemId, kind) {
    const { data, error } = await supabase.rpc('kce_shop_equip', { p_user: userId, p_item: itemId, p_kind: kind });
    if (error) {
      if (error.code === 'PGRST202' || /does not exist|not found/i.test(error.message || '')) {
        return { ok: false, error: '商店暂不可用，请稍后重试' };
      }
      throw error;
    }
    return data || { ok: false, error: '装备失败' };
  },

  // ---------- 文件 / 头像上传 ----------
  // 统一的三个后端操作：签名上传、反代下载、删除。
  // S3 模式走 Worker（密钥不进前端）；Supabase 模式保留原路径并作为回退。
  workerBase() { return String(STORAGE.workerUrl || '').replace(/\/$/, ''); },
  s3Enabled() { return STORAGE.mode === 's3' && !!this.workerBase(); },

  async signUpload(key, contentType) {
    const res = await fetch(`${this.workerBase()}/sign`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-KCE-Token': STORAGE.token || '' },
      body: JSON.stringify({ key, contentType: contentType || 'application/octet-stream' })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.uploadUrl) throw new Error(data.error || `签名失败 (${res.status})`);
    return data;
  },
  async deleteStoredFile(url) {
    // 只处理本应用生成的对象；其它 URL 直接忽略
    if (this.s3Enabled() && url) {
      const m = String(url).match(/\/f\/([^?]+)/);
      if (m) {
        const key = decodeURIComponent(m[1]);
        try {
          await fetch(`${this.workerBase()}/f/${encodeURIComponent(key).replace(/%2F/gi, '/')}`, {
            method: 'DELETE', headers: { 'X-KCE-Token': STORAGE.token || '' }
          });
        } catch (_) {}
        return;
      }
    }
    if (url && url.includes('/chat-images/')) {
      const path = url.split('/chat-images/')[1].split('?')[0];
      try { await supabase.storage.from(CONFIG.bucket).remove([path]); } catch (_) {}
    }
  },
  // 先生成上传计划（含签名请求 Promise），让额度校验与签名并行，减少一次串行往返
  async createUploadPlan(file, userId) {
    const ext = (file.name.split('.').pop() || 'bin').toLowerCase().replace(/[^a-z0-9]/g, '') || 'bin';
    const path = `${userId}/${crypto.randomUUID()}.${ext}`;
    const contentType = file.type || 'application/octet-stream';
    return { path, contentType, signed: this.s3Enabled() ? this.signUpload(path, contentType) : null };
  },
  // 用 XHR 上传才能拿到真实进度；fetch 没有 upload.onprogress
  async putUpload(signed, file, contentType, onProgress, signal) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('PUT', signed.uploadUrl, true);
      xhr.setRequestHeader('Content-Type', contentType || 'application/octet-stream');
      if (xhr.upload && typeof onProgress === 'function') {
        xhr.upload.onprogress = (e) => {
          if (e.lengthComputable) onProgress(e.loaded, e.total);
        };
      }
      if (signal) {
        if (signal.aborted) { reject(new Error('上传已取消')); return; }
        signal.addEventListener('abort', () => xhr.abort(), { once: true });
      }
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) resolve(xhr);
        else reject(new Error(`上传失败 (${xhr.status})`));
      };
      xhr.onerror = () => reject(new Error('上传失败'));
      xhr.onabort = () => reject(new Error('上传已取消'));
      xhr.send(file);
    });
  },
  async upload(file, userId, plan, onProgress, signal) {
    const p = plan || await this.createUploadPlan(file, userId);
    const { path, contentType } = p;
    if (this.s3Enabled()) {
      try {
        const signed = p.signed ? await p.signed : await this.signUpload(path, contentType);
        await this.putUpload(signed, file, contentType, onProgress, signal);
        const base = (STORAGE.publicBase || this.workerBase()).replace(/\/$/, '');
        return { url: `${base}/f/${path.split('/').map(encodeURIComponent).join('/')}`, name: file.name, size: file.size };
      } catch (err) {
        console.warn('S3 上传失败，回退 Supabase Storage', err);
      }
    }
    const { error } = await supabase.storage.from(CONFIG.bucket).upload(path, file, { cacheControl: '3600', upsert: false });
    if (error) throw error;
    const { data } = supabase.storage.from(CONFIG.bucket).getPublicUrl(path);
    return { url: data.publicUrl, name: file.name, size: file.size };
  },
  async uploadAvatar(file, userId) {
    if (!file.type.startsWith('image/')) throw new Error('头像必须是图片');
    if (file.size > 5 * 1024 * 1024) throw new Error('头像不能超过 5MB');
    const ext = (file.name.split('.').pop() || 'png').toLowerCase().replace(/[^a-z0-9]/g, '') || 'png';
    const path = `${userId || 'guest'}/${crypto.randomUUID()}.${ext}`;
    const { error } = await supabase.storage.from(CONFIG.avatarBucket).upload(path, file, { cacheControl: '3600', upsert: false });
    if (error) throw error;
    const { data } = supabase.storage.from(CONFIG.avatarBucket).getPublicUrl(path);
    return data.publicUrl;
  }
};
