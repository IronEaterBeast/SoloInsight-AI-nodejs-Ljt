(() => {
  const $ = (selector) => document.querySelector(selector);
  const list = $('#businessList');
  const detail = $('#businessDetail');
  const notice = $('#businessNotice');
  const search = $('#businessSearch');
  const labels = { unread: '未审核', favorite: '收藏', ignored: '忽略' };
  const fields = { identity: '项目', description: '描述', customer: '客户', business_model: '商业模式', revenue: '收入', pricing: '定价', users: '用户数', other: '其他', website_candidate: '官网候选（未核验）' };
  let page = 1, duplicates = false, selected, currentPage, listSeq = 0, detailSeq = 0;
  function el(tag, content, parent) {
    const e = document.createElement(tag);
    if (content != null) e.textContent = content;
    parent?.append(e);
    return e;
  }
  const button = (parent, label, action) => {
    const e = el('button', label, parent);
    e.type = 'button';
    e.className = 'secondary';
    e.onclick = async () => {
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
      const a = el('a', title, parent);
      a.href = url.href;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
    } catch { /* No link for invalid URLs. */ }
  }
  const request = async (path, method = 'GET', body) => {
    const result = await fetch('/api/business' + path, { method, ...(body ? { headers: { 'Content-Type': 'application/json', 'X-Business-Action': 'local' }, body: JSON.stringify(body) } : {}) });
    const data = await result.json();
    if (!result.ok) throw new Error(data.error || '操作失败');
    return data;
  };
  const row = parent => { const e = el('div', null, parent); e.className = 'row'; return e; };
  async function refresh() {
    const seq = ++listSeq;
    const params = new URLSearchParams(new FormData(search));
    params.set('page', page);
    const rows = await request(`${duplicates ? '/duplicates' : '/projects'}?${params}`);
    if (seq !== listSeq) return;
    currentPage = page;
    list.replaceChildren();
    if (!rows.length) el('p', duplicates ? '没有疑似重复。' : '没有符合条件的项目。', list);
    for (const item of rows) {
      const line = row(list);
      if (duplicates) {
        button(line, `#${item.left_id} ${item.left_name} · ${item.left_host || '无官网'}`, () => open(item.left_id));
        button(line, `#${item.right_id} ${item.right_name} · ${item.right_host || '无官网'}`, () => open(item.right_id));
        button(line, '合并左侧到右侧', async () => {
          if (!confirm(`确认合并「${item.left_name}」到「${item.right_name}」？`)) return;
          await request(`/projects/${item.right_id}/merge`, 'POST', { fromId: item.left_id });
          await Promise.all([refresh(), open(item.right_id)]);
        });
      } else {
        button(line, `#${item.id} ${item.name}`, () => open(item.id));
        el('span', `${labels[item.status]} · ${item.mention_count} 条来源提及${item.website_host ? ` · ${item.website_host}` : ''}`, line);
      }
    }
    const paging = row(list);
    if (currentPage > 1) button(paging, '上一页', () => { page--; return refresh(); });
    el('span', `第 ${currentPage} 页`, paging);
    if (rows.length === 50) button(paging, '下一页', () => { page++; return refresh(); });
  }
  async function open(id) {
    const seq = ++detailSeq;
    const item = await request(`/projects/${id}`);
    if (seq !== detailSeq) return;
    selected = id;
    detail.replaceChildren();
    el('h3', `#${item.id} ${item.name}`, detail);
    if (item.website_url) link(el('p', '官网候选（未核验）：', detail), item.website_url);
    const edit = row(detail);
    const name = el('input', null, edit); name.value = item.name; name.maxLength = 160; name.setAttribute('aria-label', '项目名');
    const status = el('select', null, edit); status.setAttribute('aria-label', '审核状态');
    for (const [value, label] of Object.entries(labels)) el('option', label, status).value = value;
    status.value = item.status;
    const notes = el('textarea', null, detail); notes.value = item.china_notes; notes.placeholder = '中国市场备注（仅人工填写）'; notes.maxLength = 10000; notes.setAttribute('aria-label', '中国市场备注');
    const actions = row(detail);
    button(actions, '保存项目', async () => {
      await request(`/projects/${id}`, 'PATCH', { name: name.value, status: status.value, china_notes: notes.value });
      await Promise.all([refresh(), open(id)]);
    });
    button(actions, '合并其他项目到这里', async () => {
      const fromId = prompt('输入要合并进来的项目 ID');
      if (!fromId || !confirm(`确认合并 #${fromId} 到 #${id}？`)) return;
      await request(`/projects/${id}/merge`, 'POST', { fromId });
      await Promise.all([refresh(), open(id)]);
    });
    for (const merge of item.merges) {
      button(actions, `撤销合并 #${merge.from_id} ${merge.from_name}`, async () => {
        if (!confirm('恢复原项目与其来源提及？')) return;
        await request(`/projects/${id}/merges/${merge.id}/undo`, 'POST', {});
        await Promise.all([refresh(), open(id)]);
      });
    }
    const checks = [];
    for (const mention of item.mentions) {
      const section = el('section', null, detail);
      section.className = 'card';
      const heading = row(section);
      if (item.mentions.length > 1 && !item.merges.length) {
        const check = el('input', null, heading); check.type = 'checkbox'; check.setAttribute('aria-label', `选择来源提及 ${mention.url}`);
        checks.push([mention.id, check]);
      }
      link(heading, mention.url, mention.evidence[0]?.title || mention.url);
      el('span', mention.evidence[0]?.source_name || `采集源 #${mention.source_id}`, heading);
      for (const ev of mention.evidence) {
        const entry = el('div', null, section);
        el('strong', `${fields[ev.field] || ev.field}：${ev.value}${ev.is_wrong ? '（已标错）' : ''}`, entry);
        el('blockquote', ev.quote, entry);
        if (ev.review_note) el('p', ev.review_note, entry);
        const tools = row(entry);
        button(tools, `提取记录 #${ev.extraction_id}`, async () => {
          const record = await request(`/extractions/${ev.extraction_id}`);
          const snapshot = $('#businessSnapshot');
          snapshot.replaceChildren();
          el('h3', `提取 #${record.id} · ${record.status} · ${record.model || '无模型'}`, snapshot);
          el('p', new Date(record.created_at).toLocaleString(), snapshot);
          link(el('p', '实际页面：', snapshot), record.page_url);
          el('pre', record.text_snapshot, snapshot).style.whiteSpace = 'pre-wrap';
          for (const candidate of record.candidates) link(el('p', `${candidate.label} · `, snapshot), candidate.url);
          if (record.text_snapshot?.trim()) button(snapshot, '从此快照重新提取', async () => {
            const result = await request(`/extractions/${record.id}/reextract`, 'POST', {});
            el('p', `提取 #${result.id} · ${result.status} · ${result.projects ?? 0} 个项目`, snapshot);
            await Promise.all([refresh(), open(id)]);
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
      await Promise.all([refresh(), open(result.projectId)]);
    });
  }
  search.onsubmit = event => {
    event.preventDefault(); page = 1; duplicates = false; $('#businessDuplicates').textContent = '疑似重复'; refresh().catch(err => { notice.textContent = err.message; });
  };
  $('#businessDuplicates').onclick = () => {
    duplicates = !duplicates; page = 1;
    $('#businessDuplicates').textContent = duplicates ? '返回项目列表' : '疑似重复';
    refresh().catch(err => { notice.textContent = err.message; });
  };
  window.loadBusiness = () => {
    refresh().catch(err => { notice.textContent = err.message; });
    if (selected) open(selected).catch(err => { detail.replaceChildren(); notice.textContent = err.message; });
  };
})();
