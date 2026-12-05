(() => {
  const $ = (selector) => document.querySelector(selector);
  const list = $('#businessList');
  const detail = $('#businessDetail');
  const listNotice = $('#businessNotice');
  const detailNotice = $('#businessDetailNotice');
  const snapshotNotice = $('#businessSnapshotNotice');
  const paging = $('#businessPages');
  const duplicatesButton = $('#businessDuplicates');
  const search = $('#businessSearch');
  const results = $('#businessResults');
  const tabs = [...$('#businessStatusTabs').querySelectorAll('[data-status]')];
  const reviewNotice = $('#businessReviewNotice');
  const reviewError = $('#businessReviewError');
  const PAGE_SIZE = 50;
  const UNDO_MS = 6000;
  const pendingReviews = new Set();
  const undoEntries = new Map();
  const detailCache = new Map();
  const labels = { unread: '未审核', favorite: '收藏', ignored: '忽略' };
  const fields = { identity: '项目', description: '描述', customer: '客户', business_model: '商业模式', revenue: '收入', pricing: '定价', users: '用户数', other: '其他', website_candidate: '官网候选（未核验）' };
  const savedList = location.hash === '#business' ? history.state?.businessList : null;
  let page = savedList?.page ?? 1, duplicates = savedList?.duplicates ?? false, listSeq = 0, detailSeq = 0;
  search.elements.q.value = savedList?.q ?? '';
  let status = Object.hasOwn(labels, savedList?.status) ? savedList.status : 'unread';
  let expanded = null;
  search.elements.subject.value = savedList?.subject ?? '';
  let filters = Object.fromEntries(new FormData(search));
  const detailUrl = id => `/business/projects/${id}`;
  function el(tag, content, parent) {
    const e = document.createElement(tag);
    if (content != null) e.textContent = content;
    parent?.append(e);
    return e;
  }
  // Mark original-language content, not the surrounding Chinese UI. Non-English
  // sources can still appear here; do not relabel text that contains CJK characters.
  function original(tag, content, parent) {
    const e = el(tag, content, parent);
    if (/[a-z]/i.test(content || '') && !/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(content)) e.lang = 'en';
    return e;
  }
  const button = (parent, label, action) => {
    const e = el('button', label, parent);
    e.type = 'button';
    e.className = 'secondary';
    e.onclick = async () => {
      const inlineNotice = e.closest('.business-inline-detail')?.querySelector('.business-inline-notice');
      const notice = e.closest('dialog') ? snapshotNotice
        : inlineNotice || (e.closest('#panel-business-detail') ? detailNotice : listNotice);
      e.disabled = true;
      try { notice.textContent = ''; await action(); }
      catch (err) { notice.textContent = err.message; }
      finally { e.disabled = false; }
    };
    return e;
  };
  function link(parent, value, title = value) {
    try {
      const url = new URL(value);
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return;
      const a = original('a', title, parent);
      a.href = url.href;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
    } catch { /* No link for invalid URLs. */ }
  }
  const request = async (path, method = 'GET', body) => {
    const result = await fetch('/api/business' + path, { method, cache: 'no-store', ...(body ? { headers: { 'Content-Type': 'application/json', 'X-Business-Action': 'local' }, body: JSON.stringify(body) } : {}) });
    const data = await result.json();
    if (!result.ok) throw new Error(data.error || '操作失败');
    return data;
  };
  const row = parent => { const e = el('div', null, parent); e.className = 'row'; return e; };
  function clearExpansion() {
    if (!expanded) return;
    expanded.toggle.setAttribute('aria-expanded', 'false');
    expanded.panel.hidden = true;
    expanded.panel.replaceChildren();
    expanded = null;
  }
  function detailsFor(id) {
    if (!detailCache.has(id)) {
      const loading = request(`/projects/${id}`).catch(err => {
        if (detailCache.get(id) === loading) detailCache.delete(id);
        throw err;
      });
      detailCache.set(id, loading);
    }
    return detailCache.get(id);
  }
  async function loadDetail(context) {
    const { id, body, notice, inline } = context;
    const seq = ++detailSeq;
    const current = () => seq === detailSeq && (!inline || expanded === context);
    notice.textContent = '正在加载项目详情…';
    try {
      const item = await (inline ? detailsFor(id) : request(`/projects/${id}`));
      if (!current()) return;
      if (!inline) $('#businessDetailTitle').replaceChildren(original('span', `#${item.id} ${item.name}`));
      renderDetail(item, body, inline, async () => {
        detailCache.delete(id);
        if (!inline || expanded === context) await loadDetail(context);
        if (inline) await refresh();
      });
      notice.textContent = '';
    } catch (err) {
      if (!current()) return;
      notice.textContent = `项目详情加载失败：${err.message}`;
      button(notice, '重试', () => loadDetail(context));
    }
  }
  function projectToggle(parent, group, id, name) {
    const key = `${group.dataset.key}-${id}`;
    const toggle = original('button', `#${id} ${name}`, parent);
    toggle.type = 'button';
    toggle.className = 'topic-title inbox-title business-toggle secondary';
    const isExpanded = expanded?.key === key;
    const panel = isExpanded ? expanded.panel : el('div', null);
    panel.id = `business-inline-${key}`;
    panel.className = 'business-inline-detail';
    panel.hidden = !isExpanded;
    group.append(panel);
    toggle.setAttribute('aria-controls', panel.id);
    toggle.setAttribute('aria-expanded', String(isExpanded));
    if (isExpanded) expanded.toggle = toggle;
    toggle.onclick = () => {
      if (window.getSelection()?.toString()) return;
      if (expanded?.key === key) return clearExpansion();
      clearExpansion();
      panel.hidden = false;
      const notice = el('div', null, panel);
      notice.className = 'business-inline-notice';
      notice.setAttribute('role', 'status');
      const body = el('div', null, panel);
      expanded = { id, key, toggle, panel, notice, body, inline: true };
      toggle.setAttribute('aria-expanded', 'true');
      loadDetail(expanded);
    };
    return toggle;
  }
  function updateReviewVisibility() {
    for (const group of list.querySelectorAll('[data-project-id]')) {
      group.hidden = pendingReviews.has(Number(group.dataset.projectId));
    }
  }
  function dismissUndo(id) {
    const entry = undoEntries.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    entry.line.remove();
    undoEntries.delete(id);
  }
  function offerUndo(item, nextStatus) {
    const line = row(reviewNotice);
    el('span', `「${item.name}」${nextStatus === 'unread' ? '已移回未审核' : `已${labels[nextStatus]}`}。`, line);
    const undo = el('button', '撤销', line);
    undo.type = 'button';
    undo.className = 'secondary';
    undoEntries.set(item.id, { line, timer: setTimeout(() => dismissUndo(item.id), UNDO_MS) });
    undo.onclick = () => review({ ...item, status: nextStatus }, item.status, true);
  }
  async function review(item, nextStatus, undo = false) {
    if (pendingReviews.has(item.id)) return;
    dismissUndo(item.id);
    reviewError.textContent = '';
    pendingReviews.add(item.id);
    updateReviewVisibility();
    try {
      await request(`/projects/${item.id}`, 'PATCH', { status: nextStatus });
      if (expanded?.id === item.id) clearExpansion();
      detailCache.delete(item.id);
      list.querySelector(`[data-project-id="${item.id}"][data-review-status="${item.status}"]`)?.remove();
      if (undo) {
        const line = row(reviewNotice);
        el('span', `已撤销对「${item.name}」的审核，恢复为${labels[nextStatus]}。`, line);
        setTimeout(() => line.remove(), UNDO_MS);
      } else offerUndo(item, nextStatus);
      // Do not unhide the stale row before the replacement page arrives.
      await refresh();
    } catch (err) {
      reviewError.textContent = `${undo ? '撤销' : '更新审核状态'}失败：${err.message}`;
    } finally {
      pendingReviews.delete(item.id);
      updateReviewVisibility();
    }
  }
  function changeView(nextStatus, showDuplicates = false) {
    clearExpansion();
    status = nextStatus;
    duplicates = showDuplicates;
    page = 1;
    list.replaceChildren();
    paging.replaceChildren();
    return refresh();
  }
  async function refresh() {
    const seq = ++listSeq;
    const saveView = () => history.replaceState({ ...history.state, businessList: { ...filters, status, page, duplicates } }, '');
    saveView();
    for (const tab of tabs) {
      tab.setAttribute('aria-selected', String(!duplicates && tab.dataset.status === status));
      tab.tabIndex = tab.dataset.status === status ? 0 : -1;
    }
    results.setAttribute('role', duplicates ? 'region' : 'tabpanel');
    results.setAttribute('aria-labelledby', duplicates ? 'businessDuplicates' : `businessStatus-${status}`);
    duplicatesButton.textContent = duplicates ? '返回项目列表' : '疑似重复';
    listNotice.textContent = '';
    list.setAttribute('aria-busy', 'true');
    try {
      let rows;
      // Refill from the server after review; fall back if the last page becomes empty.
      do {
        const params = new URLSearchParams({ ...filters, status, page });
        rows = await request(`${duplicates ? '/duplicates' : '/projects'}?${params}`);
        if (seq !== listSeq) return;
        if (rows.length || page <= 1) break;
        page--;
      } while (true);
      saveView();
      const content = document.createDocumentFragment();
      if (!rows.length) el('div', duplicates ? '没有疑似重复。' : '没有符合条件的项目。', content).className = 'forum-cell meta';
      for (const item of rows) {
        const group = el('div', null, content);
        group.dataset.key = duplicates ? `pair-${item.left_id}-${item.right_id}` : `project-${item.id}`;
        const line = el('article', null, group);
        line.className = duplicates ? 'topic-row' : 'topic-row inbox-row';
        const main = el('div', null, line);
        main.className = 'topic-main';
        if (duplicates) {
          projectToggle(main, group, item.left_id, [item.left_name, item.left_host].filter(Boolean).join(' · '));
          projectToggle(main, group, item.right_id, [item.right_name, item.right_host].filter(Boolean).join(' · '));
          button(main, '合并左侧到右侧', async () => {
            if (!confirm(`确认合并「${item.left_name}」到「${item.right_name}」？`)) return;
            await request(`/projects/${item.right_id}/merge`, 'POST', { fromId: item.left_id });
            detailCache.delete(item.left_id);
            detailCache.delete(item.right_id);
            if (expanded?.id === item.left_id || expanded?.id === item.right_id) clearExpansion();
            await refresh();
          });
        } else {
          group.dataset.projectId = item.id;
          group.dataset.reviewStatus = item.status;
          const title = projectToggle(main, group, item.id, item.name);
          if (item.summary) original('p', item.summary, main).className = 'business-summary';
          const source = el('div', '来源：', main);
          source.className = 'business-source';
          el('span', item.source_site || '未知站点', source);
          if (item.source_title) {
            source.append(' · ');
            if (item.source_url) link(source, item.source_url, item.source_title);
            else original('span', item.source_title, source);
          } else if (item.source_url) link(source, item.source_url, '打开来源页');
          const meta = el('div', null, main);
          meta.className = 'topic-meta';
          el('span', `${item.mention_count} 条来源提及`, meta);
          if (item.website_host) el('span', `官网候选（未核验）：${item.website_host}`, meta);
          if (item.suspected_mention_count) el('span', `${item.suspected_mention_count} 条疑似非主体`, meta).className = 'topic-node';
          const flags = ['pricing', 'revenue', 'users'];
          el('span', flags.map(field => `${fields[field]}：${item.evidence_fields.includes(field) ? '有' : '—'}`).join(' · '), meta);
          const actions = row(line);
          actions.classList.add('business-review-actions');
          if (item.status === 'unread') {
            button(actions, '收藏', () => review(item, 'favorite'));
            button(actions, '忽略', () => review(item, 'ignored'));
          } else button(actions, '移回未审核', () => review(item, 'unread'));
          line.onclick = event => {
            if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey ||
                event.target.closest('a, button, input, textarea, select, label, summary, [contenteditable]') || window.getSelection()?.toString()) return;
            title.click();
          };
        }
      }
      list.replaceChildren(content);
      if (expanded && !list.contains(expanded.panel)) clearExpansion();
      updateReviewVisibility();
      paging.replaceChildren();
      const changePage = next => { clearExpansion(); page = next; return refresh(); };
      if (page > 1) button(paging, '上一页', () => changePage(page - 1));
      el('span', `第 ${page} 页`, paging).setAttribute('aria-current', 'page');
      if (rows.length === PAGE_SIZE) button(paging, '下一页', () => changePage(page + 1));
    } catch (err) {
      if (seq === listSeq) {
        clearExpansion();
        list.replaceChildren();
        paging.replaceChildren();
        listNotice.textContent = `项目列表加载失败：${err.message}`;
        button(paging, '重试', refresh);
      }
    } finally {
      if (seq === listSeq) list.removeAttribute('aria-busy');
    }
  }
  function renderDetail(item, detail, inline, reload) {
    const { id } = item;
    detail.replaceChildren();
    const settings = el('section', null, detail);
    settings.className = 'forum-cell topic-detail-content';
    if (item.website_url) link(el('p', '官网候选（未核验）：', settings), item.website_url);
    const edit = row(settings);
    const name = el('input', null, edit); name.value = item.name; name.maxLength = 160; name.setAttribute('aria-label', '项目名');
    const notes = el('textarea', null, settings); notes.value = item.china_notes; notes.placeholder = '中国市场备注（仅人工填写）'; notes.maxLength = 10000; notes.setAttribute('aria-label', '中国市场备注');
    const actions = row(settings);
    button(actions, '保存项目', async () => {
      await request(`/projects/${id}`, 'PATCH', { name: name.value, china_notes: notes.value });
      await reload();
    });
    const advanced = el('details', null, settings);
    advanced.className = 'business-detail-tools';
    el('summary', '合并与拆分', advanced);
    const tools = row(advanced);
    button(tools, '合并其他项目到这里', async () => {
      const fromId = prompt('输入要合并进来的项目 ID');
      if (!fromId || !confirm(`确认合并 #${fromId} 到 #${id}？`)) return;
      await request(`/projects/${id}/merge`, 'POST', { fromId });
      detailCache.delete(Number(fromId));
      await reload();
    });
    for (const merge of item.merges) {
      button(tools, `撤销合并 #${merge.from_id} ${merge.from_name}`, async () => {
        if (!confirm('恢复原项目与其来源提及？')) return;
        await request(`/projects/${id}/merges/${merge.id}/undo`, 'POST', {});
        detailCache.delete(merge.from_id);
        await reload();
      });
    }
    const checks = [];
    for (const mention of item.mentions) {
      const section = el('section', null, detail);
      section.className = 'forum-cell topic-detail-content';
      const heading = row(section);
      if (item.mentions.length > 1 && !item.merges.length) {
        const check = el('input', null, heading); check.type = 'checkbox'; check.setAttribute('aria-label', `选择来源提及 ${mention.url}`);
        checks.push([mention.id, check]);
      }
      link(heading, mention.url, mention.evidence[0]?.title || mention.url);
      el('span', mention.evidence[0]?.source_name || `采集源 #${mention.source_id}`, heading);
      const origin = mention.evidence.find(ev => ev.field === 'identity');
      if (origin?.title) original('p', origin.title, section);
      const subjectTools = row(section);
      const subjectState = el('select', null, subjectTools);
      subjectState.setAttribute('aria-label', '来源归属审核');
      for (const [value, label] of Object.entries({ auto: '系统判断', primary: '确认是主体', suspected: '标记疑似非主体' })) {
        el('option', label, subjectState).value = value;
      }
      subjectState.value = mention.subject_review;
      if (mention.subject_suspected) el('span', '疑似非主体，请核对来源页', subjectTools).className = 'topic-node';
      button(subjectTools, '保存归属', async () => {
        await request(`/mentions/${mention.id}/subject`, 'PATCH', { state: subjectState.value });
        await reload();
      });
      for (const ev of mention.evidence) {
        const entry = el('div', null, section);
        const label = el('strong', `${fields[ev.field] || ev.field}：`, entry);
        original('span', ev.value, label);
        if (ev.is_wrong) label.append('（已标错）');
        original('blockquote', ev.quote, entry);
        if (ev.review_note) el('p', ev.review_note, entry);
        const tools = row(entry);
        button(tools, `提取记录 #${ev.extraction_id}`, async () => {
          const record = await request(`/extractions/${ev.extraction_id}`);
          const snapshot = $('#businessSnapshot');
          snapshotNotice.textContent = '';
          snapshot.replaceChildren();
          el('h3', `提取 #${record.id} · ${record.status} · ${record.model || '无模型'}`, snapshot);
          el('p', new Date(record.created_at).toLocaleString(), snapshot);
          link(el('p', '实际页面：', snapshot), record.page_url);
          original('pre', record.text_snapshot, snapshot).style.whiteSpace = 'pre-wrap';
          for (const candidate of record.candidates) {
            const entry = el('p', null, snapshot);
            original('span', candidate.label, entry);
            entry.append(' · ');
            link(entry, candidate.url);
          }
          if (record.text_snapshot?.trim()) button(snapshot, '从此快照重新提取', async () => {
            const result = await request(`/extractions/${record.id}/reextract`, 'POST', {});
            el('p', `提取 #${result.id} · ${result.status} · ${result.projects ?? 0} 个项目`, snapshot);
            await reload();
          });
          $('#businessSnapshotDialog').showModal();
        });
        button(tools, ev.is_wrong ? '撤销标错' : '标记错误', async () => {
          const note = ev.is_wrong ? '' : prompt('错误说明（可空）', ev.review_note);
          if (note === null) return;
          await request(`/evidence/${ev.id}`, 'PATCH', { wrong: !ev.is_wrong, note });
          await reload();
        });
      }
    }
    if (checks.length) button(tools, '将勾选来源拆成新项目', async () => {
      const mentionIds = checks.filter(([, check]) => check.checked).map(([key]) => key);
      if (!mentionIds.length) throw new Error('请勾选要拆分的来源');
      const name = prompt('新项目名称');
      if (!name) return;
      const result = await request(`/projects/${id}/split`, 'POST', { name, mentionIds });
      await reload();
      (inline ? listNotice : detailNotice).textContent = `已拆出新项目 #${result.projectId}。`;
    });
  }
  search.onsubmit = event => {
    event.preventDefault();
    filters = Object.fromEntries(new FormData(search));
    changeView(status);
  };
  duplicatesButton.onclick = () => changeView(status, !duplicates);
  for (const [index, tab] of tabs.entries()) {
    tab.onclick = () => { if (duplicates || status !== tab.dataset.status) changeView(tab.dataset.status); };
    tab.onkeydown = event => {
      const keys = { ArrowLeft: (index + tabs.length - 1) % tabs.length, ArrowRight: (index + 1) % tabs.length, Home: 0, End: tabs.length - 1 };
      if (!Object.hasOwn(keys, event.key)) return;
      event.preventDefault();
      const next = tabs[keys[event.key]];
      next.focus();
      next.click();
    };
  }
  $('#businessReturn').onclick = event => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const previous = window.navigation?.entries()[window.navigation.currentEntry.index - 1];
    const url = previous?.url ? new URL(previous.url) : null;
    if (url?.origin === location.origin && url.pathname === '/' && url.hash === '#business') {
      event.preventDefault();
      history.back();
    }
  };
  window.loadBusiness = () => {
    clearExpansion();
    detailCache.clear();
    return refresh();
  };
  window.loadBusinessDetail = id => loadDetail({ id: Number(id), body: detail, notice: detailNotice });
})();
