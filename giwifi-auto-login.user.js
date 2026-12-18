// ==UserScript==
// @name         giWiFi 校园网自动认证
// @namespace    local.gi-wifi.auto-login
// @version      2.2.1
// @description  在 giWiFi/gportal 认证页面自动填写并提交校园网账号，认证中自动点掉提示框，成功后关闭页面
// @author       https://github.com/yss161
// @match        *://*/gportal/web/login*
// @match        *://*/gportal/web/*
// @run-at       document-idle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_xmlhttpRequest
// @grant        window.close
// @connect      connect.rom.miui.com
// @connect      wifi.vivo.com.cn
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  /*
   * 上方的 match 改成自己的校园网认证地址。
   * 账号和密码不再写死在脚本里，请通过 Tampermonkey 菜单“设置 giWiFi 账号”保存。
   */
  const DEFAULT_CONFIG = {
    username: '',
    password: '',

    // 当前页面的固定选择器；一般不需要修改。
    usernameSelector: '#loginForm input[name="user_account"]',
    passwordSelector: '#loginForm input[name="user_password"]',
    submitSelector: '#btn_login',

    // 是否打开页面后自动提交。验证码存在时会自动停止提交。
    autoSubmit: true,
    submitDelayMs: 350,

    // 认证过程中检测到“认证中 / 2秒后关闭”提示框时，
    // 直接点它的关闭按钮（×），走页面自己的关闭流程；点不动才退化为隐藏。
    closeAuthDialogEarly: true,

    // 认证成功后关闭提示框，并尝试关闭当前浏览器页面/窗口。
    autoCloseAfterAuth: true,
    closeDelayMs: 120,
    authTimeoutMs: 30000
  };
  const PENDING_AUTH_KEY = 'giwifiPendingAuth';
  const AUTH_DIALOG_TEXT = /认证中|请勿关闭当前页面|认证成功|认证失败|秒后.{0,4}关闭/;
  const DIALOG_SELECTORS = [
    '.aui_outer',
    '.aui_state',
    '.artDialog',
    '.art-dialog',
    '.layui-layer',
    '[role="dialog"]'
  ].join(',');
  const CLOSE_BUTTON_SELECTORS = [
    'a.aui_close',
    '.aui_close',
    '.artDialog_close',
    '.layui-layer-close',
    '[title*="关闭"]',
    '[aria-label*="关闭"]',
    'a[href^="javascript:/*artDialog*/"]'
  ].join(',');
  const MASK_SELECTORS = [
    '.aui_lock',
    '.aui_state_lock',
    '.aui_mask',
    '.artDialog-mask',
    '.layui-layer-shade'
  ].join(',');
  const POLL_MS = 350;

  // 用来判断“现在已经能上外网了”，也就是认证真的成功。
  const ONLINE_PROBE_URLS = [
    'http://connect.rom.miui.com/generate_204',
    'http://wifi.vivo.com.cn/generate_204'
  ];

  const SELECTORS = {
    username: [
      '#loginForm input[name="user_account"]',
      'input[name="username"]',
      'input[name="userName"]',
      'input[name="user"]',
      'input[name="account"]',
      'input[name="loginName"]',
      'input[id="username"]',
      'input[id="userName"]',
      'input[id="account"]',
      'input[id="loginName"]',
      'input[autocomplete="username"]'
    ],
    password: [
      '#loginForm input[name="user_password"]',
      'input[type="password"]',
      'input[name="password"]',
      'input[name="passwd"]',
      'input[name="pwd"]',
      'input[id="password"]',
      'input[id="passwd"]',
      'input[id="pwd"]',
      'input[autocomplete="current-password"]'
    ],
    submit: [
      '#btn_login',
      'button[type="submit"]',
      'input[type="submit"]',
      'button[id*="login" i]',
      'button[name*="login" i]',
      'input[id*="login" i]',
      'input[name*="login" i]',
      'button[class*="login" i]',
      'a[id*="login" i]',
      'button',
      'input[type="button"]'
    ]
  };

  let config = loadConfig();
  let attemptInProgress = false;
  let loginSubmitted = false;
  let observer;
  let scanTimer;
  let authMonitorTimer;
  let authTimeoutTimer;
  let probeTimer;
  let authStartedAt = 0;
  let authStartUrl = '';
  let closeScheduled = false;
  let successSignalAtSubmit = false;
  let authDialogEl = null;
  let dialogDismissed = false;
  let probeInFlight = false;
  let baselineOnline = null;
  let lastProbeOnline = false;

  function loadConfig() {
    const stored = typeof GM_getValue === 'function'
      ? GM_getValue('giwifiConfig', {})
      : {};
    return { ...DEFAULT_CONFIG, ...(stored || {}) };
  }

  function saveConfig(nextConfig) {
    config = { ...DEFAULT_CONFIG, ...nextConfig };
    if (typeof GM_setValue === 'function') {
      GM_setValue('giwifiConfig', config);
    }
  }

  function registerMenu() {
    if (typeof GM_registerMenuCommand !== 'function') return;

    GM_registerMenuCommand('设置 giWiFi 账号', () => {
      const username = window.prompt('校园网账号：', config.username || '');
      if (username === null) return;

      const password = window.prompt('校园网密码：', '');
      if (password === null) return;

      saveConfig({ ...config, username, password });
      window.alert('账号信息已保存，刷新页面后生效。');
    });

    GM_registerMenuCommand(
      config.autoSubmit ? '关闭自动提交' : '开启自动提交',
      () => {
        saveConfig({ ...config, autoSubmit: !config.autoSubmit });
        window.alert(`自动提交已${config.autoSubmit ? '开启' : '关闭'}，刷新页面后生效。`);
      }
    );

    GM_registerMenuCommand(
      config.autoCloseAfterAuth ? '关闭认证后自动关窗' : '开启认证后自动关窗',
      () => {
        saveConfig({ ...config, autoCloseAfterAuth: !config.autoCloseAfterAuth });
        window.alert(
          `认证后自动关窗已${config.autoCloseAfterAuth ? '开启' : '关闭'}，刷新页面后生效。`
        );
      }
    );

    GM_registerMenuCommand(
      config.closeAuthDialogEarly ? '改为：不自动点关闭提示框' : '改为：自动点关闭提示框',
      () => {
        saveConfig({ ...config, closeAuthDialogEarly: !config.closeAuthDialogEarly });
        window.alert(
          `认证提示框已改为${config.closeAuthDialogEarly ? '自动点关闭' : '保持原样'}，刷新页面后生效。`
        );
      }
    );

    GM_registerMenuCommand('立即关闭认证提示框', () => {
      const closed = dismissAuthDialog({ force: true });
      window.alert(closed ? '认证提示框已关闭。' : '当前没有检测到认证提示框。');
    });

    GM_registerMenuCommand('清除已保存的账号信息', () => {
      if (!window.confirm('确定清除已保存的校园网账号和密码吗？')) return;
      saveConfig({ ...config, username: '', password: '' });
      window.alert('账号信息已清除。');
    });
  }

  function isVisible(element) {
    if (!element) return false;
    const style = window.getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    return style.display !== 'none'
      && style.visibility !== 'hidden'
      && rect.width > 0
      && rect.height > 0;
  }

  function firstMatch(selectors, root = document) {
    for (const selector of selectors) {
      try {
        const match = root.querySelector(selector);
        if (isVisible(match)) return match;
      } catch {
        // 忽略用户配置中的无效选择器，继续尝试默认选择器。
      }
    }
    return null;
  }

  function getPageText() {
    return document.body?.innerText || '';
  }

  function dialogText(dialog) {
    return `${dialog.innerText || ''} ${dialog.textContent || ''}`.trim();
  }

  function findPasswordInput() {
    return firstMatch([
      config.passwordSelector,
      ...SELECTORS.password
    ].filter(Boolean));
  }

  function findUsernameInput(passwordInput) {
    const configured = firstMatch([config.usernameSelector].filter(Boolean));
    if (configured) return configured;

    const known = firstMatch(SELECTORS.username);
    if (known) return known;

    // 通用文本框只在该表单内部查找，避免误填页面上的其它输入框。
    if (passwordInput && passwordInput.form) {
      return firstMatch([
        'input[type="text"]',
        'input[type="tel"]',
        'input[type="email"]',
        'input:not([type])'
      ], passwordInput.form);
    }

    return null;
  }

  function findSubmitButton(form, passwordInput) {
    const configured = config.submitSelector
      ? firstMatch([config.submitSelector], form || document)
      : null;
    if (configured) return configured;

    const nearby = firstMatch(SELECTORS.submit, form || document);
    if (nearby) return nearby;

    if (passwordInput) {
      const formElement = passwordInput.form;
      if (formElement) {
        return firstMatch(SELECTORS.submit, formElement);
      }
    }

    return null;
  }

  function setInputValue(input, value) {
    if (!input) return;

    const prototype = Object.getPrototypeOf(input);
    const descriptor = Object.getOwnPropertyDescriptor(prototype, 'value');
    if (descriptor && descriptor.set) {
      descriptor.set.call(input, value);
    } else {
      input.value = value;
    }

    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    input.dispatchEvent(new Event('blur', { bubbles: true }));
  }

  function hasCaptcha() {
    const captchaInputs = document.querySelectorAll([
      'input[name*="captcha" i]',
      'input[name*="verify" i]',
      'input[name*="vcode" i]',
      'input[name="code"]',
      'input[id*="captcha" i]',
      'input[id*="verify" i]',
      'input[id*="vcode" i]'
    ].join(','));

    for (const input of captchaInputs) {
      if (isVisible(input)) return true;
    }

    const pageText = getPageText();
    return /验证码|图形码|校验码|captcha/i.test(pageText)
      && Boolean(document.querySelector('img[src*="captcha" i], img[src*="verify" i]'));
  }

  function isLoginPath(url = window.location.href) {
    try {
      const parsed = new URL(url, window.location.href);
      return /\/gportal\/web\/login(?:\/|$)/i.test(parsed.pathname);
    } catch {
      return /\/gportal\/web\/login(?:\/|$)/i.test(String(url));
    }
  }

  function hasAuthFailureSignal(pageText) {
    return /认证失败|登录失败|认证不成功|密码错误|账号或密码错误|authentication failed|login failed/i
      .test(pageText);
  }

  function hasAuthSuccessSignal(pageText) {
    return /认证成功|登录成功|认证通过|上网成功|联网成功|认证已完成|authentication successful|login successful/i
      .test(pageText);
  }

  // ---------- 认证提示框处理 ----------

  // 被脚本隐藏过的提示框也要能找回并读到文字，用来判断认证结果。
  function locateAuthDialog() {
    const dialogs = document.querySelectorAll(DIALOG_SELECTORS);
    for (const dialog of dialogs) {
      const text = dialogText(dialog);
      if (!text || !AUTH_DIALOG_TEXT.test(text)) continue;
      if (isVisible(dialog) || isHiddenByUs(dialog)) return dialog;
    }
    return null;
  }

  function isHiddenByUs(dialog) {
    const holder = dialog.closest('.aui_outer, .artDialog, .art-dialog, .layui-layer') || dialog;
    return holder.dataset.giwifiHidden === '1';
  }

  // 按真实鼠标事件序列点一下，保证页面用 addEventListener / 内联 onclick
  // 绑定的关闭逻辑都能收到。
  function realClick(element) {
    if (!element) return false;
    const pageWin = pageWindow();
    const rect = element.getBoundingClientRect();
    const base = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: pageWin,
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2,
      button: 0,
      buttons: 1
    };

    try {
      const Mouse = pageWin.MouseEvent || MouseEvent;
      const Pointer = pageWin.PointerEvent || window.PointerEvent;
      if (Pointer) {
        element.dispatchEvent(new Pointer({
          ...base,
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true
        }));
      }
      element.dispatchEvent(new Mouse('mousedown', base));
      if (Pointer) {
        element.dispatchEvent(new Pointer({
          ...base,
          buttons: 0,
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true
        }));
      }
      element.dispatchEvent(new Mouse('mouseup', { ...base, buttons: 0 }));
      element.dispatchEvent(new Mouse('click', { ...base, buttons: 0 }));
    } catch {
      try {
        element.click();
      } catch {
        return false;
      }
    }
    return true;
  }

  function hideAuthDialogElement(dialog) {
    const holder = dialog.closest('.aui_outer, .artDialog, .art-dialog, .layui-layer') || dialog;
    holder.dataset.giwifiHidden = '1';
    holder.style.setProperty('display', 'none', 'important');
    document.querySelectorAll(MASK_SELECTORS).forEach((mask) => {
      mask.style.setProperty('display', 'none', 'important');
    });
    [document.documentElement, document.body].forEach((el) => {
      if (el && el.style.overflow === 'hidden') el.style.overflow = '';
    });
  }

  function callPageArtClose() {
    try {
      const pageArt = pageWindow().art;
      if (pageArt && pageArt.dialog && typeof pageArt.dialog.close === 'function') {
        pageArt.dialog.close();
        return true;
      }
    } catch {
      // 页面没有 artDialog 全局对象时忽略。
    }
    return false;
  }

  // 点“×”走页面自己的关闭逻辑；点不动再调 art.dialog.close()；
  // 最后才用隐藏兜底，保证不会残留遮罩。
  function dismissAuthDialog(options = {}) {
    const dialog = locateAuthDialog() || authDialogEl;
    if (!dialog || !dialog.isConnected) return false;
    if (dialogDismissed && !options.force) return false;

    const closeButton = dialog.querySelector(CLOSE_BUTTON_SELECTORS);
    const clicked = closeButton ? realClick(closeButton) : false;
    if (!clicked) callPageArtClose();

    window.setTimeout(() => {
      const still = locateAuthDialog();
      if (still && isVisible(still)) {
        // 页面没响应点击，才退化为隐藏，遮罩一起清掉。
        hideAuthDialogElement(still);
      }
      document.querySelectorAll(MASK_SELECTORS).forEach((mask) => {
        if (isVisible(mask)) mask.style.setProperty('display', 'none', 'important');
      });
    }, 200);

    dialogDismissed = true;
    return true;
  }

  function stopAuthenticationMonitor() {
    window.clearInterval(authMonitorTimer);
    window.clearInterval(probeTimer);
    window.clearTimeout(authTimeoutTimer);
    authMonitorTimer = undefined;
    probeTimer = undefined;
    authTimeoutTimer = undefined;
  }

  function pageWindow() {
    return typeof unsafeWindow !== 'undefined' && unsafeWindow ? unsafeWindow : window;
  }

  function showCloseFallback() {
    try {
      document.title = '认证成功';
      const box = document.createElement('div');
      Object.assign(box.style, {
        position: 'fixed',
        inset: '0',
        zIndex: '2147483647',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '24px',
        background: '#f5f7fa',
        color: '#1f2937',
        textAlign: 'center',
        font: '16px/1.6 system-ui, -apple-system, "Segoe UI", sans-serif'
      });

      const title = document.createElement('div');
      Object.assign(title.style, {
        fontSize: '22px',
        fontWeight: '600',
        marginBottom: '8px'
      });
      title.textContent = '认证成功';

      const hint = document.createElement('div');
      hint.textContent = '浏览器不允许脚本关闭此标签页，请手动关闭本页。';

      box.append(title, hint);
      document.body.replaceChildren(box);
    } catch {
      notify('认证成功，但浏览器阻止了自动关闭，请手动关闭当前标签页。', true);
    }
  }

  function closeSelf() {
    // 1) 页面自身的 close：对“由脚本打开的小窗口”有效，能直接关掉整个窗口。
    try {
      pageWindow().close();
    } catch {
      // 忽略限制。
    }

    window.setTimeout(() => {
      if (window.closed) return;

      // 2) 油猴的 close（@grant window.close）：能关掉同窗口里非最后一个标签页。
      try {
        window.close();
      } catch {
        // 忽略限制。
      }

      window.setTimeout(() => {
        if (window.closed) return;

        try {
          window.close();
        } catch {
          // 忽略限制。
        }

        window.setTimeout(() => {
          if (window.closed) return;
          showCloseFallback();
        }, 300);
      }, 300);
    }, 300);
  }

  function handleAuthenticationSuccess() {
    if (closeScheduled) return;
    closeScheduled = true;
    stopAuthenticationMonitor();
    forgetPendingAuthentication();
    dismissAuthDialog({ force: true });
    notify('认证成功，正在关闭页面...');

    window.setTimeout(closeSelf, Math.max(0, Number(config.closeDelayMs) || 0));
  }

  // ---------- 联网探测 ----------

  function gmProbe204(url) {
    return new Promise((resolve) => {
      if (typeof GM_xmlhttpRequest !== 'function') {
        resolve(false);
        return;
      }
      try {
        GM_xmlhttpRequest({
          method: 'GET',
          url,
          timeout: 2000,
          headers: { 'Cache-Control': 'no-cache' },
          onload: (response) => resolve(response.status === 204),
          onerror: () => resolve(false),
          ontimeout: () => resolve(false),
          onabort: () => resolve(false)
        });
      } catch {
        resolve(false);
      }
    });
  }

  // 任一个探测点返回 204 就算在线，不用等另一个超时。
  function isOnlineNow() {
    return new Promise((resolve) => {
      let pending = ONLINE_PROBE_URLS.length;
      let settled = false;
      ONLINE_PROBE_URLS.forEach((url) => {
        gmProbe204(url).then((ok) => {
          pending -= 1;
          if (settled) return;
          if (ok) {
            settled = true;
            resolve(true);
          } else if (pending === 0) {
            settled = true;
            resolve(false);
          }
        });
      });
    });
  }

  function startProbeLoop() {
    if (typeof GM_xmlhttpRequest !== 'function') return;

    const tick = () => {
      if (probeInFlight) return;
      probeInFlight = true;
      isOnlineNow()
        .then((online) => {
          if (baselineOnline === null) baselineOnline = online;
          lastProbeOnline = online;
        })
        .finally(() => {
          probeInFlight = false;
        });
    };

    tick();
    probeTimer = window.setInterval(tick, 1200);
  }

  // ---------- 认证结果判定 ----------

  function hasPendingAuthentication() {
    try {
      const pending = JSON.parse(sessionStorage.getItem(PENDING_AUTH_KEY) || 'null');
      if (!pending || !Number.isFinite(pending.startedAt)) return null;
      if (Date.now() - pending.startedAt > Math.max(
        5000,
        Number(config.authTimeoutMs) || 30000
      )) {
        sessionStorage.removeItem(PENDING_AUTH_KEY);
        return null;
      }
      return pending;
    } catch {
      return null;
    }
  }

  function rememberPendingAuthentication() {
    try {
      sessionStorage.setItem(PENDING_AUTH_KEY, JSON.stringify({
        startedAt: authStartedAt,
        startUrl: authStartUrl
      }));
    } catch {
      // 某些隐私模式会禁用 sessionStorage，仍继续使用当前页面监控。
    }
  }

  function forgetPendingAuthentication() {
    try {
      sessionStorage.removeItem(PENDING_AUTH_KEY);
    } catch {
      // 忽略不可用的 sessionStorage。
    }
  }

  function checkAuthenticationCompletion() {
    if (!config.autoCloseAfterAuth || closeScheduled) return;

    const pageText = getPageText();
    const dialog = locateAuthDialog();

    if (dialog) {
      authDialogEl = dialog;
      const text = dialogText(dialog);

      if (hasAuthFailureSignal(text)) {
        stopAuthenticationMonitor();
        forgetPendingAuthentication();
        dismissAuthDialog({ force: true });
        notify('认证失败，请检查账号或密码后重试。', true);
        return;
      }

      if (hasAuthSuccessSignal(text)) {
        handleAuthenticationSuccess();
        return;
      }

      // 还是“认证中”：直接点它的 ×，不陪它数完 2 秒。
      if (config.closeAuthDialogEarly && isVisible(dialog) && !dialogDismissed) {
        dismissAuthDialog();
      }
    }

    if (Date.now() - authStartedAt < 700) return;

    if (hasAuthFailureSignal(pageText)) {
      stopAuthenticationMonitor();
      forgetPendingAuthentication();
      dismissAuthDialog({ force: true });
      notify('认证失败，请检查账号或密码后重试。', true);
      return;
    }

    if (hasAuthSuccessSignal(pageText) && !successSignalAtSubmit) {
      handleAuthenticationSuccess();
      return;
    }

    // 认证成功后一般会跳离登录页。
    if (window.location.href !== authStartUrl && !isLoginPath(window.location.href)) {
      handleAuthenticationSuccess();
      return;
    }

    // 最可靠的判断：认证后能直连外网；提交前本来就能上网则不用这条。
    if (baselineOnline === false && lastProbeOnline) {
      handleAuthenticationSuccess();
    }
  }

  function startAuthenticationMonitor() {
    startAuthenticationMonitorFrom(Date.now(), window.location.href);
  }

  function startAuthenticationMonitorFrom(startedAt, startUrl) {
    if (!config.autoCloseAfterAuth || authMonitorTimer) return;

    authStartedAt = startedAt;
    authStartUrl = startUrl;
    closeScheduled = false;
    authDialogEl = null;
    dialogDismissed = false;
    baselineOnline = null;
    lastProbeOnline = false;
    successSignalAtSubmit = hasAuthSuccessSignal(getPageText());
    rememberPendingAuthentication();
    startProbeLoop();
    authMonitorTimer = window.setInterval(checkAuthenticationCompletion, POLL_MS);
    checkAuthenticationCompletion();
  }

  function isLoginButton(element) {
    if (!element || !(element instanceof Node)) return false;
    const passwordInput = findPasswordInput();
    const form = document.querySelector('#loginForm');
    const submitButton = findSubmitButton(form, passwordInput);
    return Boolean(submitButton && (element === submitButton || submitButton.contains(element)));
  }

  function likelyLoginPage(passwordInput) {
    if (!passwordInput) return false;
    const url = `${location.pathname}${location.search}`.toLowerCase();
    const text = getPageText();
    return /login|gportal|认证|登录|上网/.test(`${url} ${text}`.toLowerCase());
  }

  function notify(message, isError = false) {
    let box = document.getElementById('giwifi-auto-login-status');
    if (!box) {
      box = document.createElement('div');
      box.id = 'giwifi-auto-login-status';
      Object.assign(box.style, {
        position: 'fixed',
        right: '16px',
        top: '16px',
        zIndex: '2147483647',
        maxWidth: 'min(360px, calc(100vw - 32px))',
        padding: '10px 14px',
        borderRadius: '6px',
        color: '#fff',
        background: '#1677ff',
        boxShadow: '0 4px 14px rgba(0, 0, 0, .22)',
        font: '14px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif'
      });
      document.body.appendChild(box);
    }

    box.textContent = message;
    box.style.background = isError ? '#d9363e' : '#1677ff';
    window.clearTimeout(notify.timer);
    notify.timer = window.setTimeout(() => box.remove(), 5000);
  }

  function tryLogin() {
    if (attemptInProgress || loginSubmitted) return;

    // 只在登录页处理，避免在门户首页等页面弹出“未设置账号”的提示。
    const passwordInput = findPasswordInput();
    if (!likelyLoginPage(passwordInput)) return;

    if (!config.username || !config.password) {
      notify('请先通过 Tampermonkey 菜单设置 giWiFi 账号和密码。', true);
      return;
    }

    if (hasCaptcha()) {
      notify('检测到验证码，请手动填写验证码后提交。', true);
      return;
    }

    const usernameInput = findUsernameInput(passwordInput);
    if (!usernameInput) {
      notify('未找到账号输入框，请在脚本顶部配置 usernameSelector。', true);
      return;
    }

    const form = document.querySelector('#loginForm');
    const submitButton = findSubmitButton(form, passwordInput);
    if (!submitButton) {
      notify('未找到 giWiFi 登录按钮，请检查页面是否加载完整。', true);
      return;
    }

    attemptInProgress = true;
    try {
      setInputValue(usernameInput, config.username);
      setInputValue(passwordInput, config.password);
      notify(config.autoSubmit ? '正在提交校园网认证...' : '账号密码已填写，请手动提交。');

      if (config.autoSubmit) {
        loginSubmitted = true;
        // 页面按钮的 onclick 会调用 login('loginForm')，其中包含 AES 加密和动态隐藏参数。
        window.setTimeout(() => {
          attemptInProgress = false;
          if (!submitButton.isConnected) {
            loginSubmitted = false;
            return;
          }
          startAuthenticationMonitor();
          submitButton.click();
        }, Math.max(0, Number(config.submitDelayMs) || 0));
      } else {
        attemptInProgress = false;
      }
    } catch (error) {
      attemptInProgress = false;
      throw error;
    }
  }

  function start() {
    registerMenu();

    document.addEventListener('click', (event) => {
      if (isLoginButton(event.target)) {
        loginSubmitted = true;
        startAuthenticationMonitor();
      }
    }, true);

    const pending = hasPendingAuthentication();
    if (pending) {
      startAuthenticationMonitorFrom(pending.startedAt, pending.startUrl || window.location.href);
      checkAuthenticationCompletion();
    }

    tryLogin();

    // 网站 DOM 变动很频繁，节流后再尝试，避免每次变动都重复扫描。
    observer = new MutationObserver(() => {
      if (loginSubmitted || attemptInProgress) return;
      window.clearTimeout(scanTimer);
      scanTimer = window.setTimeout(tryLogin, 300);
    });
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true
    });

    // 某些认证页会先异步加载登录表单，稍后再补一次尝试（已提交则直接跳过）。
    window.setTimeout(() => {
      if (!loginSubmitted) tryLogin();
    }, 1200);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
})();