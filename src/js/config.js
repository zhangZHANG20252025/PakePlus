// 公共配置与工具函数（本文件为全新实现，不复用参考应用代码）
// 兜底版本；实际显示与比较由 version.json 决定，打包脚本会自动把这里同步为 version.json 的 version
export const APP_VERSION = '2.1.3';

export const CONFIG = {
  url: 'https://fwiabmpensyucfdsajok.supabase.co',
  key: 'sb_publishable_CVA-1CGPLj2ffhya_1aoKw_4IkdwMeM',
  bucket: 'chat-images',
  avatarBucket: 'avatars',
  lobbyId: '00000000-0000-4000-8000-000000000001',
  pageSize: 80,
  // 机器人对外 API，由 kce-storage Worker 转发，地址里不暴露 supabase
  botApiBase: 'https://kce-storage-pages.pages.dev/bot'
};

// 文件存储后端：
//   mode='supabase' -> 用 Supabase Storage（原方案，1GB 存储 / 5GB 出站）
//   mode='s3'       -> 用 S3 兼容存储（缤纷云），经 Worker 签名与反代
// 部署 worker/kce-storage.js 后，把 workerUrl / token 填进来即可切换，
// 桶保持私有，AccessKey/SecretKey 只放在 Worker 环境变量里。
export const STORAGE = {
  mode: 's3',                                // 已切到 Cloudflare Pages 反代 + 缤纷云私有桶
  workerUrl: 'https://kce-storage-pages.pages.dev', // Pages 域名，国内可直连，无需自定义域/NS
  token: 'Sx2HwX9S6epPRFAWoWRjT5iF',   // 与 Worker/Pages 的 BF_UPLOAD_TOKEN 一致（等同 anon key，非存储密钥）
  publicBase: 'https://kce-storage-pages.pages.dev', // 文件 URL 前缀
  endpoint: 'kce-chat.s3.bitiful.net', // 仅作记录，实际签名在 Worker 完成
  bucket: 'kce-chat',
  region: 'cn-east-1'
};

export const EMOJIS = ['😀','😄','😁','😂','🤣','😊','😍','🥰','😎','🤔','😅','😭','😡','🥳','😴','🤝','👍','👎','👏','🙏','💪','❤️','🔥','✨','🎉','🌈','☀️','🌙','⭐','💡','📌','✅','❌','⏰','📎','📷','🎵','🍀','☕','🚀'];

export const $ = (id) => document.getElementById(id);
export const el = (tag, cls, html) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (html !== undefined) node.innerHTML = html;
  return node;
};
export const escapeHtml = (s = '') => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const initials = (name = '') => String(name).trim().slice(0, 1).toUpperCase() || '';
export const uidShort = (id = '') => String(id).slice(0, 8);

export function formatTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const yesterday = new Date(now); yesterday.setDate(now.getDate() - 1);
  if (sameDay) return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  if (d.toDateString() === yesterday.toDateString()) return '昨天 ' + d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  return d.toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' });
}
export function dayLabel(ts) {
  const d = new Date(ts); const now = new Date();
  if (Number.isNaN(d.getTime())) return '';
  if (d.toDateString() === now.toDateString()) return '今天';
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return '昨天';
  return d.toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' });
}
export function isSameDay(a, b) { return new Date(a).toDateString() === new Date(b).toDateString(); }

let toastTimer = null;
export function toast(text, type = '') {
  const wrap = $('toastWrap');
  const node = el('div', 'toast ' + type, escapeHtml(text));
  wrap.appendChild(node);
  setTimeout(() => node.remove(), 3200);
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { if (wrap.children.length > 4) wrap.firstChild.remove(); }, 100);
}

export function avatarHtml(profile, cls = 'avatar avatar-md') {
  const name = profile?.display_name || profile?.username || '';
  const url = profile?.avatar_url;
  const bg = colorFor(profile?.id || name);
  return `<span class="${cls}" style="background:${url ? 'transparent' : bg}">${url
    ? `<img src="${escapeHtml(url)}" alt="" onerror="this.style.display='none';this.parentElement.textContent='${escapeHtml(initials(name))}'">`
    : escapeHtml(initials(name))}</span>`;
}
function colorFor(seed) {
  let h = 0;
  for (const ch of String(seed)) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return `hsl(${h} 62% 52%)`;
}
