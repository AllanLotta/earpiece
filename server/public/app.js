// Earpiece UI: vanilla JS, no external requests. Talks to the server via
// GET /api/state, SSE /api/events and POST /api/*.
(() => {
  'use strict';
  const $ = (s) => document.querySelector(s);
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const clock = (sec) => { const s = Math.max(0, Math.floor(sec || 0)); const h = Math.floor(s / 3600); const m = Math.floor((s % 3600) / 60); const r = String(s % 60).padStart(2, '0'); return h ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${String(m).padStart(2, '0')}:${r}`; };
  const store = { get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } }, set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} } };

  const ICON = {
    copy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>',
    pin: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5"/><path d="M9 3h6l-1 6 4 4v2H6v-2l4-4z"/></svg>',
    x: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>',
    ok: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12l5 5 9-10"/></svg>',
  };

  // One glyph and one gradient per action (button id). Unknown ids get the default.
  const G = (d) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
  const LOOK = {
    answer: { g: ['#3b82f6', '#22d3ee'], i: G('<path d="M21 12a8 8 0 0 1-11.6 7.1L4 20.5l1.4-4.9A8 8 0 1 1 21 12z"/><path d="M8.5 11h7M8.5 14h4.5"/>') },
    say: { g: ['#ff4fa3', '#ff8a4c'], i: G('<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/>') },
    followup: { g: ['#ffb020', '#ff6a3d'], i: G('<path d="M9.2 9a3 3 0 0 1 5.8 1c0 2-3 2.6-3 4.5"/><circle cx="12" cy="18" r=".6" fill="currentColor"/><circle cx="12" cy="12" r="9.2"/>') },
    recap: { g: ['#12c98f', '#16b4c9'], i: G('<path d="M9 6h11M9 12h11M9 18h11"/><circle cx="4.5" cy="6" r="1"/><circle cx="4.5" cy="12" r="1"/><circle cx="4.5" cy="18" r="1"/>') },
    explain: { g: ['#8b5cf6', '#5b6cff'], i: G('<path d="M9 18h6M10 21h4"/><path d="M12 3a6 6 0 0 0-3.6 10.8c.7.6 1.1 1.3 1.1 2.2h5c0-.9.4-1.6 1.1-2.2A6 6 0 0 0 12 3z"/>') },
    context: { g: ['#06b6d4', '#4f7bff'], i: G('<path d="M4 5a2 2 0 0 1 2-2h12v15H6a2 2 0 0 0-2 2z"/><path d="M4 20a2 2 0 0 0 2 1h12v-3"/><path d="M9 7.5h5"/>') },
    deep: { g: ['#b14dff', '#ff4f9a'], i: G('<path d="M12 3l1.8 4.7L18.5 9.5l-4.7 1.8L12 16l-1.8-4.7L5.5 9.5l4.7-1.8z"/><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z"/>') },
    actions: { g: ['#f5c400', '#ff8f1f'], i: G('<rect x="3.5" y="3.5" width="17" height="17" rx="4"/><path d="M8 12.5l2.7 2.7L16.5 9.3"/>') },
    ask: { g: ['#7c5cff', '#d04cff'], i: G('<path d="M4 19l2-5L17 3l4 4L10 18z"/><path d="M14 6l4 4"/>') },
  };
  const look = (id) => LOOK[id] || LOOK.ask;
  const paint = (node, id) => { const l = look(id); node.style.setProperty('--g1', l.g[0]); node.style.setProperty('--g2', l.g[1]); };

  const S = {
    meeting: { open: false }, buttons: [], cards: new Map(), dismissed: new Set(), pinned: new Set(),
    turns: [], live: { me: '', them: '' }, capture: {}, llm: {}, usage: null, auto: 'questions', locale: 'en-US', locales: ['en-US'], notePrefix: 'Note',
    clicks: new Map(), meetingBase: null,
    speakers: { active: false, clusters: [], people: [], participants: [], voices: [] },
  };

  // ---------------- API ----------------
  async function api(path, body) {
    const r = await fetch(path, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    let j = {}; try { j = await r.json(); } catch {}
    if (!r.ok || j.error) throw new Error(j.error || `HTTP ${r.status}`);
    return j;
  }

  let toastTimer;
  function toast(text, ms = 4000) {
    const t = $('#toast'); t.textContent = text; t.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, ms);
  }

  // ---------------- top bar ----------------
  function renderMeeting() {
    const m = S.meeting;
    const b = $('#startStop');
    $('#title').textContent = m.open ? m.title : 'No meeting';
    const rec = $('#recovered');
    rec.hidden = !(m.open && m.recovered);
    if (m.open && m.recovered) rec.title = `The server went down and came back (down ~${m.recovered.downSec} s). The transcript continues in the same file: ${m.mdPath}`;
    $('#titleInput').hidden = !!m.open;
    $('#title').parentElement.hidden = !m.open;
    $('#timer').hidden = !m.open;
    b.disabled = !!m.closing;
    if (m.closing) { b.textContent = 'Saving…'; b.className = 'btn'; }
    else if (m.open) { b.textContent = 'End'; b.className = 'btn'; }
    else { b.textContent = 'Start'; b.className = 'btn primary'; }
    S.meetingBase = m.open ? { elapsed: m.elapsedSec || 0, at: performance.now() } : null;
    const saved = $('#lastSaved');
    if (!m.open && m.last && m.last.mdPath) saved.textContent = `Last meeting saved to ${m.last.mdPath}`;
    else saved.textContent = '';
    tick();
  }
  function tick() {
    if (!S.meetingBase) return;
    $('#timer').textContent = clock(S.meetingBase.elapsed + (performance.now() - S.meetingBase.at) / 1000);
  }
  setInterval(tick, 1000);

  let stopArmed = null;
  $('#startStop').addEventListener('click', async (ev) => {
    ev.currentTarget.blur(); // keep hotkeys on the page, and Enter from re-clicking it
    try {
      if (S.meeting.open) {
        if (!stopArmed) {
          const b = $('#startStop'); b.textContent = 'End call?'; b.className = 'btn danger';
          stopArmed = setTimeout(() => { stopArmed = null; renderMeeting(); }, 3000);
          return;
        }
        clearTimeout(stopArmed); stopArmed = null;
        S.meeting = { ...S.meeting, closing: true }; renderMeeting();
        const r = await api('/api/meeting/stop', {});
        toast(`Saved: ${r.mdPath}`, 6000);
      } else {
        const title = $('#titleInput').value.trim();
        await api('/api/meeting/start', title ? { title } : {});
        $('#titleInput').value = '';
      }
    } catch (e) { toast(e.message); refresh(); }
  });

  function renderCapture() {
    const c = S.capture || {};
    const pill = $('#capPill');
    let cls = 'pill'; let txt = 'capture off';
    if (c.connected) {
      cls += Object.keys(c.warnings || {}).length ? ' warn' : ' ok';
      txt = c.source === 'replay' ? 'replay' : c.mode === 'file' ? 'capture (file)' : 'listening';
    } else if (S.meeting.open) { cls += ' bad'; txt = 'no capture'; }
    if (c.info) txt = c.info;
    pill.className = cls; pill.lastElementChild.textContent = txt;
    pill.title = c.connected ? `Capture connected (${c.source}${c.mode ? `, ${c.mode}` : ''})` : 'Earpiece.app is not connected';
    renderLevels(c.levels || {});
    renderWarnings();
  }
  function renderLevels(lv) {
    const w = (x) => `${Math.min(100, Math.round(Math.sqrt(Math.max(0, x || 0)) * 260))}%`;
    $('#lvMe').style.width = w(lv.me);
    $('#lvThem').style.width = w(lv.them);
  }

  const LLM_TXT = { off: 'AI off', starting: 'AI warming up', warm: 'AI ready', busy: 'AI thinking', error: 'AI error' };
  function renderLlm() {
    const l = S.llm || {};
    const anyBusy = (l.workers || []).some((w) => w.state === 'busy' && w.role !== 'gate');
    const st = !l.running ? 'off' : l.fast === 'error' ? 'error' : anyBusy ? 'busy' : l.fast;
    if (!!l.auth !== !!renderLlm.auth) { renderLlm.auth = !!l.auth; renderWarnings(); }
    const pill = $('#llmPill');
    pill.className = `pill ${st === 'warm' ? 'ok' : st === 'busy' ? 'busy' : st === 'starting' ? 'warn' : st === 'error' ? 'bad' : ''}`;
    pill.lastElementChild.textContent = l.auth ? (l.auth.code === 'ai_missing' ? 'AI not found' : 'AI logged out') : LLM_TXT[st] || 'AI';
    pill.title = (l.workers || []).map((w) => `${w.name}: ${w.state} · ${w.model} · ${Math.round((w.ctx || 0) / 1000)}k tokens`).join('\n') || 'The AI workers start with the meeting';
  }
  function renderUsage() {
    const u = S.usage; const p = $('#usagePill');
    if (!u || u.fiveHour == null) { p.hidden = true; return; }
    const pct = Math.round(u.fiveHour * 100);
    p.hidden = false;
    p.textContent = `5h usage ${pct}%`;
    p.className = `pill ${pct >= 92 ? 'bad-text' : pct >= 80 ? 'warn-text' : ''}`;
    const reset = u.resetsAt ? new Date(u.resetsAt * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '?';
    p.title = `Plan: 5-hour window at ${pct}% (resets at ${reset})${u.sevenDay != null ? ` · week ${Math.round(u.sevenDay * 100)}%` : ''}`;
  }
  function renderAuto() { $('#auto').value = S.auto; }
  // One button per call language worth switching to (English and the configured one).
  function renderLocale() {
    const box = $('#locale');
    const list = [...new Set([...(S.locales || []), S.locale].filter(Boolean))];
    box.hidden = list.length < 2;
    if (box.dataset.list !== list.join(',')) {
      box.dataset.list = list.join(','); box.textContent = '';
      for (const l of list) { const b = el('button', '', l.slice(0, 2).toUpperCase()); b.type = 'button'; b.dataset.l = l; b.title = l; box.append(b); }
    }
    for (const b of box.querySelectorAll('button')) b.classList.toggle('on', b.dataset.l === S.locale);
  }

  $('#auto').addEventListener('change', async (e) => { try { await api('/api/auto', { mode: e.target.value }); } catch (er) { toast(er.message); } });
  $('#locale').addEventListener('click', async (e) => {
    const l = e.target.closest('button')?.dataset.l; if (!l) return;
    try { const r = await api('/api/locale', { locale: l }); S.locale = l; renderLocale(); if (!r.sentToCapture) toast('Language saved. The capture is not connected.'); } catch (er) { toast(er.message); }
  });

  // ---------------- warnings ----------------
  S.errors = [];
  function renderWarnings() {
    const box = $('#warnings'); box.textContent = '';
    const ws = Object.values((S.capture && S.capture.warnings) || {});
    for (const w of ws) {
      const d = el('div', `warning${w.level === 'error' ? ' error' : ''}`);
      d.append(el('b', '', w.text));
      if (w.fix) d.append(el('p', '', w.fix));
      if (w.pane) {
        const b = el('button', 'btn', 'Open System Settings'); b.type = 'button';
        b.addEventListener('click', () => api('/api/open-settings', { pane: w.pane }).catch((e) => toast(e.message)));
        d.append(b);
      }
      box.append(d);
    }
    const auth = S.llm && S.llm.auth;
    if (auth) {
      const d = el('div', 'warning error');
      d.append(el('b', '', auth.text));
      if (auth.fix) d.append(el('p', '', auth.fix));
      box.append(d);
    }
    for (const n of S.errors) {
      if (auth && n.text && n.text.startsWith(auth.text)) continue; // same thing, already pinned above
      const d = el('div', 'warning error');
      d.append(el('b', '', n.text));
      const b = el('button', 'btn', 'Ok'); b.type = 'button';
      b.addEventListener('click', () => { S.errors = S.errors.filter((x) => x !== n); renderWarnings(); });
      d.append(b); box.append(d);
    }
  }

  // ---------------- buttons ----------------
  function renderButtons() {
    const box = $('#buttons'); box.textContent = '';
    for (const b of S.buttons) {
      const btn = el('button', b.lane === 'deep' ? 'deep' : '');
      btn.type = 'button'; btn.dataset.id = b.id;
      btn.title = `${b.label}${b.hotkey ? ` (key ${b.hotkey})` : ''}${b.lane === 'deep' ? ' · deep, reads your notes' : ''}`;
      if (b.hotkey) btn.append(el('kbd', '', b.hotkey));
      paint(btn, b.id);
      const ico = el('span', 'ico'); ico.innerHTML = look(b.id).i;
      btn.append(ico, el('span', 'lbl', b.label));
      btn.addEventListener('mousedown', (e) => e.preventDefault()); // keep the transcript selection
      btn.addEventListener('click', () => runButton(b.id));
      box.append(btn);
    }
  }

  function currentSelection() {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) return '';
    const n = sel.anchorNode && (sel.anchorNode.nodeType === 1 ? sel.anchorNode : sel.anchorNode.parentElement);
    if (!n || !n.closest('#transcript, #cards')) return '';
    return sel.toString().trim();
  }

  async function runButton(id) {
    const selection = currentSelection();
    const input = $('#ask').value.trim(); // {{input}} in button prompts
    const clickAt = performance.now();
    try {
      const r = await api('/api/action', { button: id, selection, input });
      if (r.card) S.clicks.set(r.card.id, clickAt);
      if (selection) window.getSelection().removeAllRanges();
      if (input) { $('#ask').value = ''; $('#ask').style.height = ''; }
    } catch (e) { toast(e.message); }
  }

  // ---------------- free text ----------------
  const ask = $('#ask');
  ask.addEventListener('input', () => { ask.style.height = 'auto'; ask.style.height = `${Math.min(120, ask.scrollHeight)}px`; });
  ask.addEventListener('keydown', async (e) => {
    if (e.key === 'Escape') { ask.blur(); return; }
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
    e.preventDefault();
    const text = ask.value.trim(); if (!text) return;
    const lane = e.metaKey || e.ctrlKey ? 'deep' : 'fast';
    const clickAt = performance.now();
    try {
      const r = await api('/api/ask', { text, lane });
      if (r.card) S.clicks.set(r.card.id, clickAt);
      ask.value = ''; ask.style.height = '';
    } catch (er) { toast(er.message); }
  });
  $('#askForm').addEventListener('submit', (e) => e.preventDefault());

  // ---------------- chips ----------------
  function renderChips(items) {
    const box = $('#chips'); box.textContent = '';
    box.hidden = !items || !items.length;
    for (const c of items || []) {
      const b = el('button', '', c); b.type = 'button';
      b.title = `${c}\n(click to get help with this)`;
      b.addEventListener('mousedown', (e) => e.preventDefault());
      b.addEventListener('click', async () => {
        const clickAt = performance.now();
        try { const r = await api('/api/ask', { text: c, lane: 'fast' }); if (r.card) S.clicks.set(r.card.id, clickAt); } catch (e) { toast(e.message); }
      });
      box.append(b);
    }
  }

  // ---------------- cards ----------------
  function inline(s) { return esc(s).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/`([^`]+)`/g, '<code>$1</code>'); }

  // Spoken part (big) vs note lines (small). Same rule as the server's
  // noteText (lib/prompts.js) and the island: an optional bullet, then
  // `Note:` or the prefix the server announces (`PT:`), exactly as written.
  function noteText(line, prefix) {
    const t = String(line ?? '').trimStart().replace(/^[-*•]\s*/, '');
    for (const p of new Set(['Note', prefix || 'Note'])) if (t.startsWith(`${p}:`)) return t.slice(p.length + 1).trim();
    return null;
  }
  function splitText(text) {
    const main = []; const pt = [];
    for (const raw of String(text || '').split('\n')) {
      const line = raw.trimEnd();
      const note = noteText(line, S.notePrefix);
      if (note !== null) pt.push(note); else main.push(line);
    }
    while (main.length && !main[main.length - 1].trim()) main.pop();
    while (main.length && !main[0].trim()) main.shift();
    return { main, pt };
  }
  function mainHtml(lines) {
    let html = ''; let inList = false;
    for (const l of lines) {
      const li = /^\s*(?:[-*•]|\d+[.)])\s+(.*)$/.exec(l);
      if (li) { if (!inList) { html += '<ul>'; inList = true; } html += `<li>${inline(li[1])}</li>`; continue; }
      if (inList) { html += '</ul>'; inList = false; }
      if (l.trim()) html += `<span class="line">${inline(l)}</span>`;
    }
    if (inList) html += '</ul>';
    return html;
  }
  function spokenText(c) { return splitText(c.text).main.join('\n').trim(); }

  function cardNode(c) {
    let n = document.querySelector(`.card[data-id="${c.id}"]`);
    if (n) return n;
    n = el('article', 'card'); n.dataset.id = c.id;
    const id = c.button || (c.auto ? 'answer' : 'ask');
    paint(n, id);
    const h = el('header');
    const tico = el('span', 'tico'); tico.innerHTML = look(id).i;
    h.append(tico);
    h.append(el('span', 'tag', c.label));
    h.append(el('span', `src${c.auto ? ' auto' : ''}`, c.auto ? 'auto' : c.lane === 'deep' ? 'deep' : c.button === 'ask' ? 'typed' : 'button'));
    h.append(el('span', 'time', ''));
    h.append(el('span', 'grow'));
    const mk = (name, title, fn) => { const b = el('button', 'icon'); b.type = 'button'; b.title = title; b.setAttribute('aria-label', title); b.innerHTML = ICON[name]; b.dataset.act = name; b.addEventListener('mousedown', (e) => e.preventDefault()); b.addEventListener('click', fn); return b; };
    h.append(mk('copy', 'Copy the part to say', () => copyCard(c.id)));
    h.append(mk('pin', 'Pin to the top', () => togglePin(c.id)));
    h.append(mk('x', 'Dismiss (Esc)', () => dismiss(c.id)));
    n.append(h);
    if (c.question || c.asked) n.append(el('blockquote', '', ''));
    n.append(el('div', 'say'));
    n.append(el('div', 'pt'));
    n.append(el('div', 'state'));
    $('#cards').prepend(n);
    return n;
  }

  function renderCard(c) {
    if (S.dismissed.has(c.id)) return;
    const n = cardNode(c);
    n.className = `card ${c.status}${S.pinned.has(c.id) ? ' pinned' : ''}`;
    // The question as the AI understood it (auto answers), the raw turn in the tooltip.
    const bq = n.querySelector('blockquote');
    if (bq) {
      bq.textContent = c.asked || c.question || '';
      bq.title = c.asked && c.question ? `Heard: ${c.question}` : '';
      bq.classList.toggle('asked', !!c.asked);
    }
    const { main, pt } = splitText(c.text);
    n.querySelector('.say').innerHTML = mainHtml(main);
    const ptBox = n.querySelector('.pt'); ptBox.innerHTML = pt.map((p) => `<div>${inline(p)}</div>`).join('');
    const parts = [clock(c.at)];
    const click = S.clicks.get(c.id);
    if (c.clientTtft != null) parts.push(`${(c.clientTtft / 1000).toFixed(1)} s`);
    else if (c.ttftMs != null) parts.push(`${(c.ttftMs / 1000).toFixed(1)} s`);
    n.querySelector('.time').textContent = parts.join(' · ');
    n.querySelector('.time').title = c.ttftMs != null ? `First text ${c.ttftMs} ms after ${c.auto ? 'the question ended' : 'the click (server)'}${click && c.clientTtft != null ? ` · ${Math.round(c.clientTtft)} ms measured in the browser` : ''}` : '';
    n.querySelector('[data-act="pin"]').classList.toggle('on', S.pinned.has(c.id));
    const st = n.querySelector('.state');
    st.className = 'state';
    if (c.status === 'streaming' && !c.text) { st.textContent = c.notice || (c.tool ? `reading your notes (${c.tool})…` : 'thinking…'); st.className = 'state thinking'; }
    else if (c.status === 'interrupted') st.textContent = 'interrupted';
    else if (c.status === 'error') { st.textContent = c.error || 'error'; st.className = 'state err'; }
    else st.textContent = '';
    $('#empty').hidden = $('#cards').children.length > 0;
  }

  function removeCard(id, animate = true) {
    const n = document.querySelector(`.card[data-id="${id}"]`);
    if (!n) return;
    if (!animate) { n.remove(); } else { n.classList.add('leaving'); setTimeout(() => { n.remove(); $('#empty').hidden = $('#cards').children.length > 0; }, 260); }
    $('#empty').hidden = $('#cards').children.length > (animate ? 1 : 0);
  }
  // Pins and dismissals survive a reload (per meeting, in this browser only).
  function saveCardState() { if (S.meeting.open) store.set('cardState', { meeting: S.meeting.id, pinned: [...S.pinned], dismissed: [...S.dismissed] }); }
  function loadCardState() {
    const st = store.get('cardState', null);
    const same = st && S.meeting.open && st.meeting === S.meeting.id;
    S.pinned = new Set(same ? st.pinned : []);
    S.dismissed = new Set(same ? st.dismissed : []);
  }
  function dismiss(id) { S.dismissed.add(id); S.pinned.delete(id); removeCard(id); saveCardState(); }
  function togglePin(id) { if (S.pinned.has(id)) S.pinned.delete(id); else S.pinned.add(id); saveCardState(); const c = S.cards.get(id); if (c) renderCard(c); }
  async function copyCard(id) {
    const c = S.cards.get(id); if (!c) return;
    const text = spokenText(c) || c.text;
    try { await navigator.clipboard.writeText(text); }
    catch {
      const t = el('textarea'); t.value = text; document.body.append(t); t.select();
      try { document.execCommand('copy'); } catch {}
      t.remove();
    }
    const b = document.querySelector(`.card[data-id="${id}"] [data-act="copy"]`);
    if (b) { b.innerHTML = ICON.ok; setTimeout(() => { b.innerHTML = ICON.copy; }, 1200); }
  }
  function topCard() {
    const nodes = [...document.querySelectorAll('#cards .card:not(.leaving)')];
    const n = nodes.find((x) => !x.classList.contains('pinned'));
    return n && n.dataset.id;
  }

  // ---------------- transcript ----------------
  const trWrap = $('#trWrap');
  const wide = () => window.matchMedia('(min-width: 900px)').matches;
  trWrap.open = store.get('trOpen', wide());
  trWrap.addEventListener('toggle', () => store.set('trOpen', trWrap.open));

  function nearBottom(box) { return box.scrollHeight - box.scrollTop - box.clientHeight < 80; }
  // ---------------- speakers ----------------
  // A "them" bubble shows the voice's name ("Maya"), or "Them 2" for a voice
  // with no name yet. Recognized by voice: dotted; confirmed by a click:
  // plain. Clicking the label opens the list of people.
  const cluster = (spk) => S.speakers.clusters.find((c) => c.spk === spk);
  function whoLabel(t) {
    if (t.speaker === 'me') return { text: 'Me', cls: '' };
    const c = t.spk && cluster(t.spk);
    if (!c) return { text: t.spk ? (t.who || 'Them') : 'Them', cls: '' };
    if (c.who) return { text: c.who.split(' ')[0], cls: c.src === 'voice' ? 'who voice' : 'who named', title: c.src === 'voice' ? `Recognized by voice (similarity ${c.sim ?? '?'}). Click to correct.` : `${c.who} (confirmed). Click to change.` };
    const sug = c.suggestion ? ` · ${c.suggestion.who}?` : '';
    return { text: `${c.label}${sug}`, cls: 'who unknown', title: `Unnamed voice${c.suggestion ? ` (maybe ${c.suggestion.who}: their name came up ${c.suggestion.votes}x)` : ''}. Click to say who it is.` };
  }
  function bubble(t) {
    const b = el('div', `bubble ${t.speaker}`);
    b.dataset.idx = t.idx;
    const ts = el('span', 'ts', `${clock(t.at)} · `);
    const w = whoLabel(t);
    const who = el(t.spk && cluster(t.spk) ? 'button' : 'span', w.cls, w.text);
    if (who.tagName === 'BUTTON') {
      who.type = 'button'; who.title = w.title || '';
      who.addEventListener('mousedown', (e) => e.preventDefault());
      who.addEventListener('click', (e) => { e.stopPropagation(); openPicker(t.spk, who); });
    }
    ts.append(who);
    b.append(ts);
    b.append(document.createTextNode(t.text));
    return b;
  }

  const picker = $('#picker');
  function closePicker() { picker.hidden = true; picker.dataset.spk = ''; }
  function openPicker(spk, anchor) {
    const c = cluster(spk); if (!c) return;
    picker.textContent = '';
    picker.dataset.spk = spk;
    picker.append(el('div', 'ptitle', `Who is ${c.label}?${!c.who && c.suggestion ? ` (maybe ${c.suggestion.who})` : ''}`));
    const list = el('div', 'plist');
    const inCall = new Set(S.speakers.participants || []);
    const names = [...(c.suggestion ? [c.suggestion.who] : []), ...(S.speakers.people || [])];
    const seen = new Set();
    for (const n of names) {
      const k = n.split(' ')[0].toLowerCase(); if (seen.has(k)) continue; seen.add(k);
      const b = el('button', `pitem${inCall.has(n) ? ' incall' : ''}${c.who && c.who.split(' ')[0].toLowerCase() === k ? ' on' : ''}`, n.split(' ')[0]);
      b.type = 'button'; b.title = `${n}${inCall.has(n) ? ' (in this call)' : ''}`;
      b.addEventListener('click', () => nameSpeaker(spk, n));
      list.append(b);
    }
    picker.append(list);
    const f = el('form', 'pfree'); f.autocomplete = 'off';
    const inp = el('input'); inp.placeholder = 'another name'; inp.maxLength = 60; inp.setAttribute('aria-label', 'Another name');
    const ok = el('button', 'btn', 'Ok'); ok.type = 'submit';
    f.append(inp, ok);
    f.addEventListener('submit', (e) => { e.preventDefault(); if (inp.value.trim()) nameSpeaker(spk, inp.value.trim()); });
    inp.addEventListener('keydown', (e) => { if (e.key === 'Escape') closePicker(); });
    picker.append(f);
    const row = el('div', 'prow');
    if (c.who) {
      const clr = el('button', 'link', 'No name'); clr.type = 'button';
      clr.addEventListener('click', () => nameSpeaker(spk, ''));
      row.append(clr);
      if ((S.speakers.voices || []).some((v) => v.who.split(' ')[0].toLowerCase() === c.who.split(' ')[0].toLowerCase())) {
        const fg = el('button', 'link danger', `Forget ${c.who.split(' ')[0]}'s voice`); fg.type = 'button';
        fg.addEventListener('click', async () => { try { await api('/api/voices/forget', { who: c.who }); toast(`${c.who}'s voice deleted from the bank.`); } catch (er) { toast(er.message); } closePicker(); });
        row.append(fg);
      }
    }
    const x = el('button', 'link', 'Close'); x.type = 'button'; x.addEventListener('click', closePicker);
    row.append(x);
    picker.append(row);
    picker.hidden = false;
    const r = anchor.getBoundingClientRect();
    picker.style.top = `${Math.round(r.bottom + window.scrollY + 4)}px`;
    picker.style.left = `${Math.round(Math.max(8, Math.min(r.left + window.scrollX, window.innerWidth - picker.offsetWidth - 8)))}px`;
  }
  async function nameSpeaker(spk, who) {
    try {
      const r = await api('/api/speaker/name', { spk, who });
      closePicker();
      if (who) toast(r.learned ? `${who.split(' ')[0]}: name saved and voice learned.` : `${who.split(' ')[0]}: name saved${r.speaker && !r.speaker.hasVoice ? ' (the voice is learned once they have spoken a few seconds)' : ''}.`);
    } catch (e) { toast(e.message); }
  }
  document.addEventListener('click', (e) => { if (!picker.hidden && !e.target.closest('#picker')) closePicker(); });
  function renderSpeakers() {
    // Labels of every bubble follow the cluster names (past turns included).
    for (const n of document.querySelectorAll('#transcript .bubble[data-idx]')) {
      const t = S.turns.find((x) => x.idx === Number(n.dataset.idx));
      if (t && t.speaker === 'them') n.replaceWith(bubble(t));
    }
  }
  function renderTranscript() {
    const box = $('#transcript'); box.textContent = '';
    for (const t of S.turns) box.append(bubble(t));
    renderLive(true);
    $('#trCount').textContent = S.turns.length ? `(${S.turns.length})` : '';
  }
  function addTurn(t) {
    const box = $('#transcript'); const stick = nearBottom(box);
    if (t.update) { // a label that arrived late
      const i = S.turns.findIndex((x) => x.idx === t.idx);
      if (i >= 0) S.turns[i] = t;
      const old = box.querySelector(`.bubble[data-idx="${t.idx}"]`);
      if (old) old.replaceWith(bubble(t));
      return;
    }
    S.turns.push(t);
    const liveNode = box.querySelector(`.bubble.live.${t.speaker}`);
    box.insertBefore(bubble(t), box.querySelector('.bubble.live'));
    if (liveNode && !S.live[t.speaker]) liveNode.remove();
    $('#trCount').textContent = `(${S.turns.length})`;
    if (stick) box.scrollTop = box.scrollHeight;
  }
  function renderLive(force) {
    const box = $('#transcript'); const stick = force || nearBottom(box);
    for (const sp of ['them', 'me']) {
      let n = box.querySelector(`.bubble.live.${sp}`);
      const txt = S.live[sp];
      if (!txt) { if (n) n.remove(); continue; }
      if (!n) { n = el('div', `bubble ${sp} live`); box.append(n); }
      n.textContent = txt;
    }
    if (stick) box.scrollTop = box.scrollHeight;
  }

  // ---------------- fix a misheard word (vocabulary) ----------------
  // Select a wrong word in the transcript, type the right spelling, Save:
  // POST /api/vocab/fix adds it as a "heard as" form; it applies from the next sentence.
  const fixForm = $('#fixForm'); const fixTo = $('#fixTo');
  let fixFrom = '';
  document.addEventListener('selectionchange', () => {
    if (document.activeElement === fixTo) return;
    const sel = window.getSelection();
    const n = sel && !sel.isCollapsed && sel.anchorNode && (sel.anchorNode.nodeType === 1 ? sel.anchorNode : sel.anchorNode.parentElement);
    const txt = n && n.closest('#transcript') ? sel.toString().replace(/\s+/g, ' ').trim().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '') : '';
    if (txt && txt.length <= 60 && txt.split(' ').length <= 5) { fixFrom = txt; $('#fixFrom').textContent = `"${txt}"`; fixForm.hidden = false; }
    else if (!fixTo.value) fixForm.hidden = true;
  });
  fixTo.addEventListener('keydown', (e) => { if (e.key === 'Escape') { fixTo.value = ''; fixForm.hidden = true; fixTo.blur(); } });
  fixForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const term = fixTo.value.trim();
    if (!fixFrom || !term) return;
    try {
      const r = await api('/api/vocab/fix', { heard: fixFrom, term });
      toast(`"${r.heard}" now becomes "${r.term}"${r.common ? ' (a common word: swapped only with context)' : ''}.`, 5000);
      fixTo.value = ''; fixForm.hidden = true; fixTo.blur(); window.getSelection().removeAllRanges();
    } catch (er) { toast(er.message, 6000); }
  });

  // ---------------- hotkeys ----------------
  document.addEventListener('keydown', (e) => {
    const t = e.target;
    const typing = t && (t.tagName === 'TEXTAREA' || t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.isContentEditable);
    if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === '/') { e.preventDefault(); ask.focus(); return; }
    if (e.key === 'Escape') { const id = topCard(); if (id) { e.preventDefault(); dismiss(id); } return; }
    const b = S.buttons.find((x) => x.hotkey && x.hotkey === e.key);
    if (b) { e.preventDefault(); runButton(b.id); }
  });

  // ---------------- state + events ----------------
  async function refresh() {
    try {
      const s = await api('/api/state');
      S.meeting = s.meeting; S.buttons = s.buttons; S.capture = s.capture; S.llm = s.llm; S.usage = s.usage;
      S.auto = s.auto; S.locale = s.locale; S.locales = s.locales || [s.locale]; S.notePrefix = s.notePrefix || 'Note';
      S.turns = s.turns || []; S.live = s.live || { me: '', them: '' };
      if (s.speakers) S.speakers = s.speakers;
      loadCardState();
      $('#cards').textContent = '';
      S.cards = new Map();
      for (const c of s.cards || []) { S.cards.set(c.id, c); renderCard(c); }
      $('#empty').hidden = $('#cards').children.length > 0;
      renderMeeting(); renderCapture(); renderLlm(); renderUsage(); renderAuto(); renderLocale(); renderButtons(); renderChips(s.chips); renderTranscript();
    } catch (e) { toast(`Is the server down? ${e.message}`); }
  }

  function connect() {
    const es = new EventSource('/api/events');
    const on = (name, fn) => es.addEventListener(name, (ev) => { let d; try { d = JSON.parse(ev.data); } catch { return; } fn(d); });
    es.addEventListener('open', refresh);
    on('meeting', (m) => {
      const wasOpen = S.meeting.open;
      S.meeting = m; renderMeeting(); renderCapture();
      if (m.open && !wasOpen) {
        S.turns = m.recovered ? S.turns : []; S.cards = new Map(); loadCardState(); $('#cards').textContent = ''; renderChips([]); $('#empty').hidden = false;
        if (m.recovered) refresh(); else renderTranscript();
      }
      if (!m.open && wasOpen && m.last) toast(`Meeting saved: ${m.last.mdPath}`, 6000);
    });
    on('transcript.turn', addTurn);
    on('transcript.partial', (p) => { S.live[p.speaker] = p.text; renderLive(); });
    on('card.start', (c) => { S.cards.set(c.id, c); renderCard(c); });
    on('card.delta', (d) => {
      const c = S.cards.get(d.id); if (!c) return;
      if (d.replace) c.text = '';
      if (d.tool) c.tool = d.tool;
      if (d.notice) c.notice = d.notice;
      if (d.asked) c.asked = d.asked;
      if (d.text) {
        if (!c.text && c.clientTtft == null && S.clicks.has(c.id)) c.clientTtft = performance.now() - S.clicks.get(c.id);
        c.text += d.text;
      }
      renderCard(c);
    });
    on('card.done', (d) => {
      const c = S.cards.get(d.id); if (!c) return;
      if (d.status === 'discarded') { S.cards.delete(d.id); removeCard(d.id); return; }
      Object.assign(c, { status: d.status, error: d.error, ttftMs: d.ttftMs ?? c.ttftMs });
      renderCard(c);
    });
    on('chips', (d) => renderChips(d.items));
    on('speakers', (d) => { S.speakers = d; renderSpeakers(); });
    on('usage', (u) => { S.usage = u; renderUsage(); });
    on('status', (d) => {
      if (d.capture) { S.capture = d.capture; renderCapture(); }
      if (d.levels) { S.capture.levels = d.levels; renderLevels(d.levels); }
      if (d.llm) { S.llm = d.llm; renderLlm(); }
      if (d.auto) { S.auto = d.auto; renderAuto(); }
      if (d.locale) { S.locale = d.locale; renderLocale(); }
      if (d.notice) {
        if (d.notice.level === 'error') { S.errors.push(d.notice); S.errors = S.errors.slice(-3); renderWarnings(); }
        else toast(d.notice.text, 5000);
      }
    });
    es.onerror = () => { $('#capPill').className = 'pill bad'; $('#capPill').lastElementChild.textContent = 'server down'; };
  }

  // In the native panel, hotkeys only reach the page once it has keyboard
  // focus. A click on the page background asks the panel for focus (a
  // deliberate gesture; no-op in a normal browser). Clicking a button never does.
  document.addEventListener('click', (e) => {
    if (e.target.closest('button, a, input, textarea, select, summary, .bubble, .say, .pt, blockquote')) return;
    try { window.webkit?.messageHandlers?.earpiece?.postMessage('focus'); } catch {}
  });

  // A new button file shows up on reload; also refresh when the panel regains focus.
  document.addEventListener('visibilitychange', () => { if (!document.hidden) api('/api/state').then((s) => { S.buttons = s.buttons; renderButtons(); }).catch(() => {}); });

  connect();
})();
