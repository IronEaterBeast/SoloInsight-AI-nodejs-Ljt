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
  const labels = { unread: '未审核', favorite: '收藏', ignored: '忽略' };
  const fields = { identity: '项目', description: '描述', customer: '客户', business_model: '商业模式', revenue: '收入', pricing: '定价', users: '用户数', other: '其他', website_candidate: '官网候选（未核验）' };
  const savedList = location.hash === '#business' ? history.state?.businessList : null;
  let page = savedList?.page ?? 1, duplicates = savedList?.duplicates ?? false, listSeq = 0, detailSeq = 0;
  search.elements.q.value = savedList?.q ?? '';
  search.elements.status.value = savedList?.status ?? '';
  search.elements.subject.value = savedList?.subject ?? '';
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
      const notice = e.closest('dialog') ? snapshotNotice : e.closest('#panel-business-detail') ? detailNotice : listNotice;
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
  function projectLink(parent, id, name) {
    const title = original('a', `#${id} ${name}`, parent);
    title.className = 'topic-title inbox-title';
    title.href = detailUrl(id);
    return title;
  }
  async function refresh() {
    const seq = ++listSeq;
    const filters = Object.fromEntries(new FormData(search));
    history.replaceState({ ...history.state, businessList: { ...filters, page, duplicates } }, '');
    duplicatesButton.textContent = duplicates ? '返回项目列表' : '疑似重复';
    listNotice.textContent = '';
    list.setAttribute('aria-busy', 'true');
    try {
      const params = new URLSearchParams({ ...filters, page });
      const rows = await request(`${duplicates ? '/duplicates' : '/projects'}?${params}`);
      if (seq !== listSeq) return;
      list.replaceChildren();
      if (!rows.length) el('div', duplicates ? '没有疑似重复。' : '没有符合条件的项目。', list).className = 'forum-cell meta';
      for (const item of rows) {
        const line = el('article', null, list);
        line.className = 'topic-row inbox-row';
        const main = el('div', null, line);
        main.className = 'topic-main';
        if (duplicates) {
          projectLink(main, item.left_id, [item.left_name, item.left_host].filter(Boolean).join(' · '));
          projectLink(main, item.right_id, [item.right_name, item.right_host].filter(Boolean).join(' · '));
          button(main, '合并左侧到右侧', async () => {
            if (!confirm(`确认合并「${item.left_name}」到「${item.right_name}」？`)) return;
            await request(`/projects/${item.right_id}/merge`, 'POST', { fromId: item.left_id });
            location.assign(detailUrl(item.right_id));
          });
        } else {
          const title = projectLink(main, item.id, item.name);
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
          el('span', labels[item.status], meta).className = 'topic-node';
          el('span', `${item.mention_count} 条来源提及`, meta);
          if (item.website_host) el('span', `官网候选（未核验）：${item.website_host}`, meta);
          if (item.suspected_mention_count) el('span', `${item.suspected_mention_count} 条疑似非主体`, meta).className = 'topic-node';
          const flags = ['pricing', 'revenue', 'users'];
          el('span', flags.map(field => `${fields[field]}：${item.evidence_fields.includes(field) ? '有' : '—'}`).join(' · '), meta);
          line.onclick = event => {
            if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.target.closest('a') || window.getSelection()?.toString()) return;
            title.click();
          };
        }
      }
      paging.replaceChildren();
      if (page > 1) button(paging, '上一页', () => { page--; return refresh(); });
      el('span', `第 ${page} 页`, paging).setAttribute('aria-current', 'page');
      if (rows.length === 50) button(paging, '下一页', () => { page++; return refresh(); });
    } catch (err) {
      if (seq === listSeq) {
        list.replaceChildren();
        paging.replaceChildren();
        listNotice.textContent = `项目列表加载失败：${err.message}`;
        button(paging, '重试', refresh);
      }
    } finally {
      if (seq === listSeq) list.removeAttribute('aria-busy');
    }
  }
  async function open(id) {
    const seq = ++detailSeq;
    const item = await request(`/projects/${id}`);
    if (seq !== detailSeq) return;
    $('#businessDetailTitle').replaceChildren(original('span', `#${item.id} ${item.name}`));
    detail.replaceChildren();
    const settings = el('section', null, detail);
    settings.className = 'forum-cell topic-detail-content';
    if (item.website_url) link(el('p', '官网候选（未核验）：', settings), item.website_url);
    const edit = row(settings);
    const name = el('input', null, edit); name.value = item.name; name.maxLength = 160; name.setAttribute('aria-label', '项目名');
    const status = el('select', null, edit); status.setAttribute('aria-label', '审核状态');
    for (const [value, label] of Object.entries(labels)) el('option', label, status).value = value;
    status.value = item.status;
    const notes = el('textarea', null, settings); notes.value = item.china_notes; notes.placeholder = '中国市场备注（仅人工填写）'; notes.maxLength = 10000; notes.setAttribute('aria-label', '中国市场备注');
    const actions = row(settings);
    button(actions, '保存项目', async () => {
      await request(`/projects/${id}`, 'PATCH', { name: name.value, status: status.value, china_notes: notes.value });
      await open(id);
    });
    button(actions, '合并其他项目到这里', async () => {
      const fromId = prompt('输入要合并进来的项目 ID');
      if (!fromId || !confirm(`确认合并 #${fromId} 到 #${id}？`)) return;
      await request(`/projects/${id}/merge`, 'POST', { fromId });
      await open(id);
    });
    for (const merge of item.merges) {
      button(actions, `撤销合并 #${merge.from_id} ${merge.from_name}`, async () => {
        if (!confirm('恢复原项目与其来源提及？')) return;
        await request(`/projects/${id}/merges/${merge.id}/undo`, 'POST', {});
        await open(id);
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
        await open(id);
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
            await open(id);
          });
          $('#businessSnapshotDialog').showModal();
        });
        button(tools, ev.is_wrong ? '撤销标错' : '标记错误', async () => {
          const note = ev.is_wrong ? '' : prompt('错误说明（可空）', ev.review_note);
          if (note === null) return;
          await request(`/evidence/${ev.id}`, 'PATCH', { wrong: !ev.is_wrong, note });
          await open(id);
        });
      }
    }
    if (checks.length) button(actions, '将勾选来源拆成新项目', async () => {
      const mentionIds = checks.filter(([, check]) => check.checked).map(([key]) => key);
      if (!mentionIds.length) throw new Error('请勾选要拆分的来源');
      const name = prompt('新项目名称');
      if (!name) return;
      const result = await request(`/projects/${id}/split`, 'POST', { name, mentionIds });
      location.replace(detailUrl(result.projectId));
    });
  }
  search.onsubmit = event => {
    event.preventDefault();
    page = 1;
    duplicates = false;
    refresh();
  };
  duplicatesButton.onclick = () => {
    duplicates = !duplicates;
    page = 1;
    refresh();
  };
  $('#businessReturn').onclick = event => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const previous = window.navigation?.entries()[window.navigation.currentEntry.index - 1];
    const url = previous?.url ? new URL(previous.url) : null;
    if (url?.origin === location.origin && url.pathname === '/' && url.hash === '#business') {
      event.preventDefault();
      history.back();
    }
  };
  window.loadBusiness = refresh;
  window.loadBusinessDetail = id => {
    detailNotice.textContent = '正在加载项目详情…';
    open(id).then(() => { detailNotice.textContent = ''; }).catch(err => {
      detailNotice.textContent = `项目详情加载失败：${err.message}`;
    });
  };
})();
