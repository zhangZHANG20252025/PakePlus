// KCE Chat 2.0 — 独立登录页逻辑（复用 db.js 的账户 API）
import { $, toast } from './config.js';
import { api } from './db.js';

const HOME = 'index.html';

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  localStorage.setItem('kce-theme', theme);
  const use = $('themeToggle').querySelector('use');
  use.setAttribute('href', theme === 'dark' ? '#i-sun' : '#i-moon');
}

function setTab(tab) {
  document.querySelectorAll('[data-tab]').forEach(b =>
    b.classList.toggle('active', b.dataset.tab === tab));
  const register = tab === 'register';
  $('extraFields').classList.toggle('hide', !register);
  $('formTitle').textContent = register ? '创建账号' : '欢迎回来';
  $('formSub').textContent = register ? '填写用户名即可开始聊天' : '登录后继续你的实时对话';
  $('submitText').textContent = register ? '注册并登录' : '登录';
  $('formFoot').textContent = register
    ? '已有账号？切换到「登录」'
    : '还没有账号？切换到「注册新账号」';
  $('loginUsername').placeholder = register ? '设置用户名，用于登录和好友搜索' : '输入用户名';
  $('loginPassword').placeholder = register ? '设置至少 4 位密码' : '输入密码';
  $('loginPassword').autocomplete = register ? 'new-password' : 'current-password';
  clearMsg();
}

function clearMsg() {
  $('formMsg').textContent = '';
  $('formMsg').className = 'form-msg';
}
function setMsg(text, type = '') {
  $('formMsg').textContent = text;
  $('formMsg').className = 'form-msg' + (type ? ' ' + type : '');
}

async function doAuth() {
  const tab = document.querySelector('[data-tab].active')?.dataset.tab || 'login';
  const username = $('loginUsername').value.trim();
  const password = $('loginPassword').value;
  const nickname = $('loginName').value.trim();
  if (!username) { setMsg('请输入用户名', 'err'); return; }
  if (!password || password.length < 4) { setMsg('请输入至少 4 位密码', 'err'); return; }
  clearMsg();
  $('submitBtn').disabled = true;
  $('submitText').textContent = '处理中…';
  try {
    if (tab === 'register') {
      await api.register(username, password, nickname, state.avatarUrl);
    } else {
      await api.signIn(username, password);
    }
    location.href = HOME;
  } catch (err) {
    setMsg(err.message || '操作失败', 'err');
    $('submitBtn').disabled = false;
    $('submitText').textContent = tab === 'register' ? '注册并登录' : '登录';
  }
}

const state = { avatarUrl: null };

function bindEvents() {
  document.querySelectorAll('[data-tab]').forEach(b =>
    b.addEventListener('click', () => setTab(b.dataset.tab)));

  $('authForm').addEventListener('submit', (e) => { e.preventDefault(); void doAuth(); });

  $('togglePwd').addEventListener('click', () => {
    const input = $('loginPassword');
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    $('togglePwd').querySelector('use').setAttribute('href', show ? '#i-eye-off' : '#i-eye');
    $('togglePwd').setAttribute('aria-label', show ? '隐藏密码' : '显示密码');
  });

  if (!window.__loginInlineBound) {
    $('themeToggle').addEventListener('click', () => {
      applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
    });
  }

  $('loginAvatar').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const url = await api.uploadAvatar(file);
      state.avatarUrl = url;
      const preview = $('avatarPreview');
      preview.src = url;
      preview.hidden = false;
      $('loginAvatar').closest('.avatar-upload').querySelector('.avatar-placeholder').classList.add('hide');
      toast('头像已就绪', 'ok');
    } catch (err) {
      toast('头像上传失败：' + err.message, 'err');
    }
  });

  // 输入框默认只读，点击聚焦后才可输入（与主应用一致）
  document.querySelectorAll('input[type="text"], input[type="password"]').forEach((el) => {
    el.dataset.clickToType = '1';
    el.readOnly = true;
  });
  document.addEventListener('focusin', (e) => {
    if (e.target?.dataset?.clickToType === '1') e.target.readOnly = false;
  });
  document.addEventListener('focusout', (e) => {
    if (e.target?.dataset?.clickToType === '1') e.target.readOnly = true;
  });
}

function initWindowControls() {
  if (window.__winControlsBound) return; // 内联脚本已绑定，避免重复
  const desktop = window.kceDesktop;
  const controls = $('loginWinControls');
  if (!controls || !desktop?.isElectron) return;
  controls.classList.remove('hide');
  $('loginWinMin').addEventListener('click', () => void desktop.winMin());
  $('loginWinMax').addEventListener('click', () => void desktop.winMax());
  $('loginWinClose').addEventListener('click', () => void desktop.winClose());
}

async function init() {
  applyTheme(localStorage.getItem('kce-theme') || 'light');
  setTab('login');
  initWindowControls();
  bindEvents();
  // 已登录用户直接进入主应用：本地会话同步命中，不走网络；否则再向服务端校验
  if (api.cachedSession()) { location.replace(HOME); return; }
  try {
    const profile = await api.restoreSession();
    if (profile) location.replace(HOME);
  } catch (_) { /* 连接失败且无缓存时停留在登录页 */ }
}

void init();
