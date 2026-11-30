/* Пульс — мессенджер с приглашением по ссылке.
 * Только текст. Контакты и сообщения хранятся в IndexedDB,
 * события между вкладками одного браузера — BroadcastChannel + storage.
 */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const els = {
    app: $('app'), empty: $('empty'), emptyTitle: $('empty-title'), emptyText: $('empty-text'),
    chat: $('chat'), contactList: $('contact-list'), search: $('search'), messages: $('messages'),
    input: $('input'), composer: $('composer'), send: $('send'), back: $('back'),
    invite: $('invite'), emptyInvite: $('empty-invite'), clearChat: $('clear-chat'),
    meBtn: $('me-btn'), meName: $('me-name'), meAvatar: $('me-avatar'),
    chatName: $('chat-name'), chatSub: $('chat-sub'), chatAvatar: $('chat-avatar'),
    modal: $('modal'), modalTitle: $('modal-title'), modalLabel: $('modal-label'),
    modalInput: $('modal-input'), modalOk: $('modal-ok'), modalCancel: $('modal-cancel'),
    toast: $('toast'),
  };

  /* ---------- IndexedDB ---------- */

  const DB_NAME = 'pulse-messenger-v2';
  const DB_VERSION = 1;
  let db = null;

  function openDB() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains('contacts')) d.createObjectStore('contacts', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('messages')) d.createObjectStore('messages', { keyPath: 'id' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function idbPut(store, value) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(store, 'readwrite');
      tx.objectStore(store).put(value);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  function idbGetAll(store) {
    return new Promise((resolve, reject) => {
      const req = db.transaction(store, 'readonly').objectStore(store).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }

  function idbDelete(store, key) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(store, 'readwrite');
      tx.objectStore(store).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  /* ---------- Утилиты ---------- */

  const uid = () => (crypto.randomUUID
    ? crypto.randomUUID()
    : 'id-' + Date.now() + '-' + Math.random().toString(36).slice(2));

  const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c]);

  function linkify(text) {
    return escapeHtml(text)
      .replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener">$1</a>')
      .replace(/\n/g, '<br>');
  }

  const formatTime = (ts) => new Date(ts).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });

  function formatDay(ts) {
    const d = new Date(ts);
    const today = new Date();
    const yesterday = new Date(today.getTime() - 864e5);
    if (d.toDateString() === today.toDateString()) return 'Сегодня';
    if (d.toDateString() === yesterday.toDateString()) return 'Вчера';
    return d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' });
  }

  const initial = (name) => escapeHtml((String(name || '?').trim()[0] || '?').toUpperCase());
  const AVATAR_COLORS = ['#35d0b0', '#4aa8ff', '#f2994a', '#9b6dff', '#ff7a90', '#7bd88f'];
  function colorFrom(name) {
    let h = 0;
    for (const c of String(name || '')) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    return AVATAR_COLORS[h % AVATAR_COLORS.length];
  }

  let toastTimer = null;
  function toast(message) {
    els.toast.textContent = message;
    els.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { els.toast.hidden = true; }, 3400);
  }

  /* ---------- Профиль (один профиль = одна вкладка) ---------- */

  function loadMe() {
    try {
      const saved = JSON.parse(sessionStorage.getItem('pulse-me') || 'null');
      if (saved?.id) return saved;
    } catch (_) { /* ignore */ }
    return { id: uid(), name: 'Вы' };
  }

  let me = loadMe();
  function saveMe() { sessionStorage.setItem('pulse-me', JSON.stringify(me)); }
  saveMe();

  const state = { contacts: [], messages: [], activeContactId: null };

  // Оба собеседника вычисляют один и тот же id чата из своих id.
  const chatIdFor = (contactId) => 'dm:' + [me.id, contactId].sort().join('~');

  /* ---------- События между вкладками ---------- */

  const channel = 'BroadcastChannel' in window ? new BroadcastChannel('pulse-sync') : null;

  function broadcast(payload) {
    const event = { ...payload, _nonce: uid() };
    try { if (channel) channel.postMessage(event); } catch (_) { /* ignore */ }
    try { localStorage.setItem('pulse-event', JSON.stringify(event)); } catch (_) { /* ignore */ }
  }

  async function handleEvent(data) {
    if (!data || typeof data !== 'object') { await load(); return; }

    if (data.kind === 'invite-accepted' && data.to === me.id && data.from?.id) {
      await addContact(data.from);
      toast(`${data.from.name} добавил(а) вас в контакты`);
    } else if (data.kind === 'profile-update' && data.id && data.name) {
      const contact = state.contacts.find((c) => c.id === data.id);
      if (contact && contact.name !== data.name) {
        contact.name = data.name;
        await idbPut('contacts', contact);
      }
    } else if (data.kind === 'message' && data.message?.id) {
      await idbPut('messages', data.message);
    } else if (data.kind === 'clear' && data.chatId) {
      const all = await idbGetAll('messages');
      for (const m of all) if (m.chatId === data.chatId) await idbDelete('messages', m.id);
    }
    await load();
  }

  if (channel) channel.onmessage = (e) => handleEvent(e.data);
  window.addEventListener('storage', (e) => {
    if (e.key !== 'pulse-event' || !e.newValue) return;
    try { handleEvent(JSON.parse(e.newValue)); } catch (_) { /* ignore */ }
  });

  /* ---------- Контакты ---------- */

  async function addContact({ id, name }) {
    if (!id || id === me.id) return;
    if (state.contacts.some((c) => c.id === id)) return;
    await idbPut('contacts', {
      id, name: name || 'Участник', createdAt: Date.now(), lastReadAt: 0,
    });
  }

  function lastMessageFor(contactId) {
    const chatId = chatIdFor(contactId);
    let last = null;
    for (const m of state.messages) {
      if (m.chatId === chatId && (!last || m.ts >= last.ts)) last = m;
    }
    return last;
  }

  function preview(m) {
    if (!m) return 'Нет сообщений';
    return m.text || '';
  }

  /* ---------- Приглашение по ссылке ---------- */

  function buildInviteLink() {
    const url = new URL(location.href);
    url.hash = 'invite=' + encodeURIComponent(me.id) + '&name=' + encodeURIComponent(me.name);
    return url.toString();
  }

  async function acceptInvite(inviterId, inviterName) {
    // Открывший ссылку сайт считается другим человеком: даём ему новый профиль.
    me = { id: uid(), name: 'Вы' };
    saveMe();
    renderMe();

    await addContact({ id: inviterId, name: inviterName });
    broadcast({ kind: 'invite-accepted', from: { id: me.id, name: me.name }, to: inviterId });

    try { history.replaceState(null, '', location.pathname + location.search); } catch (_) { /* ignore */ }

    state.activeContactId = inviterId;
    await load();
    toast('Контакт добавлен: ' + (inviterName || 'Участник'));
  }

  async function showInviteLink() {
    const link = buildInviteLink();
    const result = await openModal({
      title: 'Ссылка-приглашение',
      label: 'Отправьте эту ссылку человеку',
      value: link,
      readonly: true,
      ok: 'Скопировать',
    });
    if (result == null) return;
    try {
      await navigator.clipboard.writeText(link);
      toast('Ссылка скопирована');
    } catch (_) {
      toast('Выделите ссылку и скопируйте её вручную');
    }
  }

  /* ---------- Загрузка и отрисовка ---------- */

  async function load() {
    const [contacts, messages] = await Promise.all([idbGetAll('contacts'), idbGetAll('messages')]);
    state.contacts = contacts;
    state.messages = messages.sort((a, b) => a.ts - b.ts);
    if (!state.contacts.some((c) => c.id === state.activeContactId)) state.activeContactId = null;
    renderContacts();
    await renderActive();
  }

  function renderContacts() {
    const query = els.search.value.trim().toLocaleLowerCase('ru');
    const contacts = state.contacts.slice().sort((a, b) => {
      const la = lastMessageFor(a.id)?.ts || a.createdAt || 0;
      const lb = lastMessageFor(b.id)?.ts || b.createdAt || 0;
      return lb - la;
    });

    const hasContacts = state.contacts.length > 0;
    els.emptyTitle.textContent = hasContacts ? 'Выберите контакт' : 'Контактов пока нет';
    els.emptyText.textContent = hasContacts
      ? 'Выберите собеседника в левом списке.'
      : 'Нажмите «Пригласить» и отправьте ссылку человеку.';

    els.contactList.innerHTML = contacts.map((c) => {
      const last = lastMessageFor(c.id);
      if (query && !(c.name + ' ' + preview(last)).toLocaleLowerCase('ru').includes(query)) return '';
      const unread = state.messages.filter(
        (m) => m.chatId === chatIdFor(c.id) && m.senderId !== me.id && m.ts > (c.lastReadAt || 0)
      ).length;
      return `
        <button class="contact-item ${c.id === state.activeContactId ? 'active' : ''}" data-contact="${escapeHtml(c.id)}">
          <span class="avatar-wrap">
            <span class="avatar" style="background:${colorFrom(c.name)}">${initial(c.name)}</span>
            <span class="online-dot"></span>
          </span>
          <span class="contact-item-body">
            <span class="contact-item-top">
              <span class="contact-item-name">${escapeHtml(c.name)}</span>
              <span class="contact-item-time">${last ? formatTime(last.ts) : ''}</span>
            </span>
            <span class="contact-item-bottom">
              <span class="contact-item-preview">${escapeHtml(preview(last))}</span>
              ${unread ? `<span class="badge">${unread > 99 ? '99+' : unread}</span>` : ''}
            </span>
          </span>
        </button>`;
    }).join('');
  }

  async function renderActive() {
    const contact = state.contacts.find((c) => c.id === state.activeContactId);
    els.empty.hidden = !!contact;
    els.chat.hidden = !contact;
    if (!contact) return;

    els.chatName.textContent = contact.name;
    els.chatSub.textContent = 'контакт';
    els.chatAvatar.textContent = initial(contact.name);
    els.chatAvatar.style.background = colorFrom(contact.name);
    renderMessages();
  }

  function renderMessages() {
    const chatId = chatIdFor(state.activeContactId);
    const list = state.messages.filter((m) => m.chatId === chatId);
    let html = '';
    let lastDay = '';

    for (const m of list) {
      const day = formatDay(m.ts);
      if (day !== lastDay) {
        html += `<div class="date-divider"><span>${escapeHtml(day)}</span></div>`;
        lastDay = day;
      }
      const mine = m.senderId === me.id;
      const meta = `<div class="meta">${formatTime(m.ts)}${mine ? '<span class="check">✓✓</span>' : ''}</div>`;
      const avatar = mine ? '<span class="row-spacer"></span>' :
        `<span class="avatar" style="background:${colorFrom(m.senderName)}">${initial(m.senderName)}</span>`;
      html += `<div class="row ${mine ? 'mine' : 'theirs'}">
        ${avatar}
        <div class="bubble">${linkify(m.text)}${meta}</div>
      </div>`;
    }

    els.messages.innerHTML = html || '<div class="date-divider"><span>Начните переписку</span></div>';
    requestAnimationFrame(() => { els.messages.scrollTop = els.messages.scrollHeight; });
  }

  /* ---------- Действия ---------- */

  async function sendText(text) {
    const value = text.trim();
    if (!value || !state.activeContactId) return;
    const message = {
      id: uid(),
      chatId: chatIdFor(state.activeContactId),
      senderId: me.id,
      senderName: me.name,
      type: 'text',
      text: value,
      ts: Date.now(),
    };
    await idbPut('messages', message);
    broadcast({ kind: 'message', message });
    await load();
  }

  async function markRead(contactId) {
    const contact = state.contacts.find((c) => c.id === contactId);
    if (!contact) return;
    const chatId = chatIdFor(contactId);
    let last = 0;
    for (const m of state.messages) if (m.chatId === chatId && m.ts > last) last = m.ts;
    if ((contact.lastReadAt || 0) < last) {
      contact.lastReadAt = last;
      await idbPut('contacts', contact);
      renderContacts();
    }
  }

  async function openContact(id) {
    state.activeContactId = id;
    els.app.dataset.view = 'chat';
    await markRead(id);
    await load();
    els.input.focus();
  }

  async function clearActiveChat() {
    if (!state.activeContactId || !confirm('Удалить всю переписку с этим контактом?')) return;
    const chatId = chatIdFor(state.activeContactId);
    for (const m of state.messages) if (m.chatId === chatId) await idbDelete('messages', m.id);
    broadcast({ kind: 'clear', chatId });
    await load();
    toast('Переписка удалена');
  }

  function renderMe() {
    els.meName.textContent = me.name;
    els.meAvatar.textContent = initial(me.name);
  }

  async function changeName() {
    const name = (await openModal({
      title: 'Ваше имя',
      label: 'Как вас видят собеседники',
      value: me.name,
      placeholder: 'Ваше имя',
    }))?.trim();
    if (!name || name === me.name) return;
    me.name = name;
    saveMe();
    renderMe();
    broadcast({ kind: 'profile-update', id: me.id, name });
    await load();
  }

  function autoGrow() {
    els.input.style.height = 'auto';
    els.input.style.height = Math.min(els.input.scrollHeight, 130) + 'px';
    els.send.disabled = !els.input.value.trim();
  }

  /* ---------- Модальное окно ---------- */

  let modalResolve = null;
  function openModal({ title, label, value = '', placeholder = '', ok = 'Готово', readonly = false }) {
    return new Promise((resolve) => {
      els.modalTitle.textContent = title;
      els.modalLabel.firstElementChild.textContent = label;
      els.modalInput.value = value;
      els.modalInput.placeholder = placeholder;
      els.modalInput.readOnly = readonly;
      els.modalOk.textContent = ok;
      els.modal.hidden = false;
      modalResolve = resolve;
      setTimeout(() => {
        els.modalInput.focus();
        if (readonly) els.modalInput.select();
      }, 40);
    });
  }
  function closeModal(value) {
    els.modal.hidden = true;
    const resolve = modalResolve;
    modalResolve = null;
    if (resolve) resolve(value);
  }

  /* ---------- События интерфейса ---------- */

  function bind() {
    els.composer.addEventListener('submit', async (e) => {
      e.preventDefault();
      const value = els.input.value;
      els.input.value = '';
      autoGrow();
      await sendText(value);
    });

    els.input.addEventListener('input', autoGrow);
    els.input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        els.composer.requestSubmit();
      }
    });

    els.contactList.addEventListener('click', (e) => {
      const item = e.target.closest('[data-contact]');
      if (item) openContact(item.dataset.contact);
    });
    els.back.addEventListener('click', () => { els.app.dataset.view = 'list'; });
    els.invite.addEventListener('click', showInviteLink);
    els.emptyInvite.addEventListener('click', showInviteLink);
    els.clearChat.addEventListener('click', clearActiveChat);
    els.meBtn.addEventListener('click', changeName);
    els.search.addEventListener('input', renderContacts);

    els.modalOk.addEventListener('click', () => closeModal(els.modalInput.value));
    els.modalCancel.addEventListener('click', () => closeModal(null));
    els.modal.addEventListener('click', (e) => { if (e.target === els.modal) closeModal(null); });
    els.modalInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') closeModal(els.modalInput.value);
      if (e.key === 'Escape') closeModal(null);
    });
  }

  async function init() {
    try {
      db = await openDB();
    } catch (_) {
      toast('Недоступно хранилище IndexedDB');
      return;
    }

    renderMe();
    autoGrow();
    bind();

    const params = new URLSearchParams(location.hash.replace(/^#/, ''));
    const inviterId = params.get('invite');
    if (inviterId) await acceptInvite(inviterId, params.get('name'));
    else await load();
  }

  init();
})();
