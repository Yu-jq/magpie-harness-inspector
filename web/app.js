import { requestEntries, protocolNames } from './protocols.js';

const $ = (id) => document.getElementById(id);
const access = new URLSearchParams(location.hash.slice(1)).get('access');
const pretty = (value) => JSON.stringify(value, null, 2);
const fmt = (n) => (n == null ? '—' : Number(n).toLocaleString('zh-CN'));
const time = (date) => new Date(date).toLocaleTimeString('zh-CN', { hour12: false });
const size = (bytes) => (bytes >= 1024 ? (bytes / 1024).toFixed(1) + ' KiB' : (bytes || 0) + ' B');
const tabs = ['请求头', '正文', '上下文', '工具', '对比', '响应', '重放'];
const drafts = new Map();
let status,
  rows = [],
  selected = '',
  baseline = '',
  tab = '请求头',
  detail,
  version = 0,
  revision = -1;
let pageCount = 1,
  filter = '',
  searchTimer,
  toastTimer,
  listVersion = 0,
  running;
function el(tag, text, style) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (style) node.className = style;
  return node;
}
function button(title, fn, style) {
  const control = el('button', title, style);
  control.onclick = fn;
  return control;
}
function line(...children) {
  const row = el('div', null, 'line');
  row.append(...children);
  return row;
}
function notice(message) {
  const container = $('options').open ? $('options') : document.body;
  container.append($('notice'));
  $('notice').textContent = message;
  $('notice').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($('notice').hidden = true), 3500);
}
window.addEventListener('unhandledrejection', (e) => notice(e.reason.message));
async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const input = el('textarea');
    input.value = text;
    const container = $('options').open ? $('options') : document.body;
    container.append(input);
    input.select();
    const ok = document.execCommand('copy');
    input.remove();
    if (!ok) return notice('复制失败，请手动选择文本');
  }
  notice('已复制');
}
async function api(path, body, signal) {
  const res = await fetch('./api/' + path, {
    method: body ? 'POST' : 'GET',
    signal,
    headers: { Authorization: 'Bearer ' + access, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw Error(data.error || '本地服务连接失败');
  return data;
}
function badge(record) {
  const labels = { failed: '连接失败', pending: '进行中', cancelled: '取消', incomplete: '中断' };
  return el(
    'span',
    labels[record.state] || record.status,
    record.status >= 400 || ['failed', 'incomplete'].includes(record.state) ? 'bad' : 'ok',
  );
}
function sessionKey(row) {
  return row.session ? JSON.stringify([row.client, row.session]) : '';
}
function visible() {
  return rows.filter((row) => $('session').value === '*' || sessionKey(row) === $('session').value);
}
function refreshRows() {
  const list = visible();
  $('count').textContent = list.length + ' 条';
  const container = $('rows');
  container.replaceChildren();
  if (!list.length) container.append(el('p', filter ? '没有匹配的记录' : '等待模型请求…'));
  for (const row of list) {
    const current = row.id === selected;
    const item = button(
      '',
      () => {
        baseline = '';
        select(row.id);
      },
      current ? 'active' : '',
    );
    item.append(
      line(el('span', time(row.started), 'mono'), badge(row)),
      el('strong', (row.parent ? '↳ 重放 · ' : '') + row.model),
      el(
        'small',
        [
          protocolNames[row.protocol],
          size(row.bytes),
          row.duration != null ? row.duration + ' ms' : '…',
        ].join(' · '),
      ),
      el(
        'small',
        (row.session || '未分组').slice(0, 32) +
          (row.usage?.input != null ? ' · ' + fmt(row.usage.input) + ' 输入' : ''),
      ),
    );
    item.title = row.client + ' · ' + row.path;
    container.append(item);
  }
}
async function loadRows() {
  const ticket = ++listVersion;
  const records = [];
  let more = false;
  for (let page = 0; page < pageCount; page++) {
    const data = await api('list?q=' + encodeURIComponent(filter) + '&offset=' + page * 200);
    if (ticket !== listVersion) return;
    records.push(...data.rows);
    more = data.more;
    if (!more) break;
  }
  $('more').hidden = !more;
  rows = records;
  const group = $('session');
  const prev = group.value;
  group.replaceChildren(new Option('全部会话', '*'));
  const options = new Map(
    rows.map((r) => [sessionKey(r), r.session ? r.session + ' · ' + r.client : '未分组']),
  );
  for (const [key, label] of options) group.add(new Option(label, key));
  group.value = options.has(prev) ? prev : '*';
  const current = visible().find((row) => row.id === selected);
  if (!current) {
    baseline = '';
    return select(visible()[0]?.id);
  }
  if (detail?.record.state !== current.state && tab !== '重放') return select(selected);
  refreshRows();
}
function defaultBase(row) {
  if (row.parent) return row.parent;
  if (row.previousId)
    return (
      rows.find((r) => !r.parent && r.client === row.client && r.responseId === row.previousId)?.id || ''
    );
  if (!row.session) return '';
  return (
    rows.find((r) => !r.parent && r.started < row.started && sessionKey(r) === sessionKey(row))?.id || ''
  );
}
async function select(id) {
  const ticket = ++version;
  selected = id || '';
  refreshRows();
  $('blank').hidden = !!id;
  $('detail').hidden = !id;
  if (!id) {
    detail = null;
    $('view').replaceChildren();
    $('head').replaceChildren();
    return;
  }
  const current = rows.find((row) => row.id === id);
  if (!current) return;
  const base = baseline || defaultBase(current);
  const result = await api('detail?id=' + id + '&base=' + base);
  if (ticket !== version) return;
  detail = result;
  const row = result.record;
  $('head').replaceChildren(
    line(
      el('h2', current.model),
      badge(row),
      button('删除', () => remove(row.id), 'quiet'),
    ),
    el(
      'p',
      [
        time(row.started),
        row.method + ' ' + row.path,
        size(row.request.bytes),
        row.duration != null ? row.duration + ' ms' : '进行中',
      ].join('  ·  '),
      'mono',
    ),
  );
  showTab(tab);
}
function fold(title, text, open = false) {
  const node = el('details');
  node.open = open;
  node.append(el('summary', title), el('pre', typeof text === 'string' ? text : pretty(text)));
  return node;
}
function table(pairs) {
  const result = el('table');
  for (const [key, value] of pairs) {
    const row = el('tr');
    row.append(el('td', key), el('td', value));
    result.append(row);
  }
  return result;
}
function headerView(view, request) {
  const pairs = request.headers;
  view.append(
    line(
      el('strong', pairs.length + ' 个入站字段'),
      button('复制请求头', () => copy(pairs.map((p) => p.join(': ')).join('\n'))),
    ),
    table(pairs),
  );
}
function jsonView(view, body) {
  const text = pretty(body);
  const code = el('pre', text);
  const find = el('input');
  find.type = 'search';
  find.placeholder = '在正文中查找…';
  const tree = el('div');
  tree.hidden = true;
  function branch(key, value) {
    if (value === null || typeof value !== 'object') return el('pre', key + '  ' + pretty(value));
    const group = el('details');
    const keys = Object.keys(value);
    group.append(
      el(
        'summary',
        key + ' · ' + (Array.isArray(value) ? '[' + keys.length + ']' : '{' + keys.length + '}'),
      ),
    );
    group.ontoggle = () => {
      if (!group.open || group.childElementCount > 1) return;
      const level = el('div', null, 'level');
      for (const name of keys) level.append(branch(name, value[name]));
      group.append(level);
    };
    return group;
  }
  const toggle = button('树形查看', () => {
    if (!tree.childElementCount) tree.append(branch('JSON', body));
    tree.hidden = !tree.hidden;
    code.hidden = !tree.hidden;
    toggle.textContent = tree.hidden ? '树形查看' : '查看文本';
  });
  const summary = el('small');
  let offset = 0;
  function locate() {
    if (!tree.hidden) toggle.click();
    code.textContent = text;
    if (!find.value) {
      summary.textContent = '';
      return;
    }
    const index = text.indexOf(find.value, offset);
    if (index < 0) {
      offset = 0;
      summary.textContent = '已到末尾';
      return;
    }
    const mark = el('mark', find.value);
    code.replaceChildren(text.slice(0, index), mark, text.slice(index + find.value.length));
    offset = index + find.value.length;
    $('view').scrollTop +=
      mark.getBoundingClientRect().top - $('view').getBoundingClientRect().top - 110;
    summary.textContent = '';
  }
  find.oninput = () => {
    offset = 0;
  };
  find.onkeydown = (e) => {
    if (e.key === 'Enter') locate();
  };
  view.append(
    line(
      el('strong', 'JSON'),
      toggle,
      button('复制正文', () => copy(text)),
    ),
    find,
    line(summary, button('查找下一个', locate)),
    tree,
    code,
  );
}
function metrics(data) {
  const box = el('div', null, 'tiles');
  for (const [key, value] of Object.entries(data)) {
    const tile = el('div', null, 'metric');
    tile.append(el('small', key), el('strong', value));
    box.append(tile);
  }
  return box;
}
function contextView(view, row, analysis) {
  const use = row.usage || {};
  const groups = analysis?.groups || {};
  const total = Object.values(groups).reduce((a, b) => a + b, 0);
  view.append(
    metrics({
      '输入 Token': use.input == null ? '≈ ' + fmt(total) : fmt(use.input),
      '输出 Token': fmt(use.output),
      缓存命中: fmt(use.cached),
    }),
  );
  view.append(el('h3', '上下文组成 · 估算'));
  for (const [key, name] of Object.entries({
    system: '系统与开发者指令',
    messages: '对话与调用',
    tool: '工具定义',
    tool_results: '工具结果',
  })) {
    const amount = groups[key] || 0;
    const bar = el('progress');
    bar.max = total || 1;
    bar.value = amount;
    view.append(line(el('span', name), el('span', '≈ ' + fmt(amount), 'mono')), bar);
  }
  view.append(
    el('p', '按各组件 JSON 的 UTF-8 字节数 ÷ 4 估算。顶部优先显示实际用量。'),
    el('h3', '按发送顺序'),
  );
  const body = row.request.body;
  if (body.previous_response_id)
    view.append(el('pre', 'previous_response_id · ' + body.previous_response_id));
  for (const { key, index, message } of requestEntries(row.protocol, body)) {
    const path = index === null ? key : key + '[' + index + ']';
    view.append(fold(path + ' · ' + message.role, index === null ? body[key] : body[key][index]));
  }
}
function toolsView(view, row, analysis) {
  const definitions = row.request.body.tools || [];
  view.append(el('h3', '工具调用与结果 · ' + (analysis?.calls.length || 0)));
  for (const call of analysis?.calls || []) view.append(fold(call.name + ' · ' + call.id, call, true));
  view.append(el('h3', '工具定义 · ' + definitions.length));
  for (const tool of definitions) view.append(fold(tool.function?.name || tool.name || tool.type, tool));
}
function responseView(view, row) {
  const reply = row.reply;
  if (!reply) {
    view.append(el('p', row.state === 'pending' ? '等待响应…' : '没有收到响应'));
    return;
  }
  view.append(
    metrics({ HTTP: row.status, 首段: row.firstByte + ' ms', 响应大小: size(reply.bytes) }),
    fold('响应头 · ' + reply.headers.length, reply.headers.map((pair) => pair.join(': ')).join('\n')),
  );
  if (reply.note) view.append(el('p', reply.note));
  if (reply.events) {
    const chunks = reply.events
      .map(
        ({ data }) =>
          data?.choices?.[0]?.delta?.content ||
          data?.delta?.text ||
          (data?.type === 'response.output_text.delta' ? data.delta : ''),
      )
      .filter((value) => typeof value === 'string');
    if (chunks.join('')) view.append(fold('流式文本', chunks.join(''), true));
    view.append(el('h3', 'SSE 数据事件 · ' + reply.events.length));
    for (const [i, item] of reply.events.entries())
      view.append(fold(i + 1 + ' · ' + (item.event || item.data?.type || 'data'), item.data));
  } else if (reply.body !== undefined) jsonView(view, reply.body);
}
function differences(a, b, path, items) {
  if (a === b) return;
  if (
    a &&
    b &&
    typeof a === 'object' &&
    typeof b === 'object' &&
    Array.isArray(a) === Array.isArray(b)
  ) {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      differences(
        Object.hasOwn(a, key) ? a[key] : undefined,
        Object.hasOwn(b, key) ? b[key] : undefined,
        path + (Array.isArray(a) ? '[' + key + ']' : '.' + key),
        items,
      );
    }
  } else items.push({ path, a, b });
}
function drawDiff(view, a, b) {
  const changes = [];
  function keyed(headers) {
    const counts = new Map();
    return Object.fromEntries(
      headers.map(([key, value]) => {
        const count = (counts.get(key) || 0) + 1;
        counts.set(key, count);
        return [key + '[' + count + ']', value];
      }),
    );
  }
  differences(keyed(a.headers), keyed(b.headers), 'headers', changes);
  differences(a.body, b.body, 'body', changes);
  view.append(el('h3', changes.length + ' 处变化'));
  for (const item of changes) {
    view.append(el('code', item.path));
    if (item.a !== undefined) view.append(el('pre', '− ' + pretty(item.a), 'removed'));
    if (item.b !== undefined) view.append(el('pre', '+ ' + pretty(item.b), 'added'));
  }
}
function diffView(view, row, previous, analysis) {
  const list = el('select');
  list.add(new Option('选择比较基线', ''));
  for (const other of rows)
    if (other.id !== row.id)
      list.add(
        new Option(
          time(other.started) +
            ' · ' +
            other.model +
            ' · ' +
            (other.session || '未分组') +
            ' · ' +
            other.id.slice(0, 6),
          other.id,
        ),
      );
  list.value = previous?.id || '';
  list.onchange = () => {
    baseline = list.value;
    select(selected);
  };
  view.append(list);
  if (!previous) {
    view.append(el('p', '请选择另一条请求进行对比。带会话标识的请求会自动匹配已加载列表中的上一轮。'));
    return;
  }
  view.append(
    el(
      'p',
      '基线 ' +
        time(previous.started) +
        ' → 当前 ' +
        time(row.started) +
        ' · ' +
        (row.request.bytes - previous.request.bytes) +
        ' B',
    ),
  );
  if (analysis)
    view.append(
      metrics({
        系统指令: analysis.systemChanged ? '变化' : '一致',
        工具定义: analysis.toolsChanged ? '变化' : '一致',
      }),
    );
  drawDiff(view, previous.request, row.request);
  if (row.parent && row.reply && previous.reply) {
    view.append(el('h3', '原响应与重放响应'));
    drawDiff(
      view,
      { headers: previous.reply.headers, body: previous.reply.body || previous.reply.events },
      { headers: row.reply.headers, body: row.reply.body || row.reply.events },
    );
  }
}
function ask(message, action) {
  return new Promise((resolve) => {
    const dialog = el('dialog');
    const cancel = button('取消', () => dialog.close());
    const accept = button(action, () => dialog.close('accept'), 'primary');
    dialog.append(el('h2', message), el('p'), line(cancel, accept));
    dialog.onclose = () => {
      dialog.remove();
      resolve(dialog.returnValue === 'accept');
    };
    document.body.append(dialog);
    dialog.showModal();
  });
}
function replayView(view, row) {
  const allowed = row.request.headers.filter(
    ([k, v]) =>
      !v.includes('[已遮盖]') &&
      !/^(host$|connection$|keep-alive$|content-|proxy-|accept-encoding|transfer-encoding|expect$|sec-|origin|forwarded|x-forwarded|upgrade$|trailer$|te$)/i.test(
        k,
      ),
  );
  const draft = drafts.get(row.id) || { body: pretty(row.request.body), headers: pretty(allowed) };
  const body = el('textarea');
  body.id = 'draft';
  body.value = draft.body;
  body.spellcheck = false;
  const headers = el('textarea');
  headers.value = draft.headers;
  headers.spellcheck = false;
  headers.oninput = body.oninput = () => {
    draft.body = body.value;
    draft.headers = headers.value;
    drafts.set(row.id, draft);
    preview.replaceChildren();
  };
  const preview = el('div');
  function read() {
    const values = JSON.parse(headers.value);
    if (
      !Array.isArray(values) ||
      values.some(
        (pair) => !Array.isArray(pair) || pair.length !== 2 || pair.some((v) => typeof v !== 'string'),
      )
    )
      throw Error('请求头应为名称和值组成的二元数组');
    return { id: row.id, headers: values, body: JSON.parse(body.value) };
  }
  const compare = button('检查修改', () => {
    try {
      preview.replaceChildren();
      drawDiff(preview, { headers: allowed, body: row.request.body }, read());
    } catch (error) {
      notice(error.message);
    }
  });
  const send = button(
    running ? '取消发送' : '发送到模型',
    async () => {
      if (running) {
        running.abort();
        return;
      }
      let input;
      try {
        input = read();
      } catch (error) {
        notice(error.message);
        return;
      }
      if (!(await ask('通过 Magpie 发送一次新的模型请求？可能产生模型费用。', '确认发送'))) return;
      running = new AbortController();
      send.textContent = '取消发送';
      try {
        const result = await api('replay', input, running.signal);
        filter = '';
        $('search').value = '';
        $('session').value = '*';
        pageCount = 1;
        await loadRows();
        baseline = row.id;
        tab = '对比';
        await select(result.id);
        notice(result.state === 'done' ? '重放已完成' : '请检查重放状态');
      } catch (error) {
        notice(error.name === 'AbortError' ? '已取消' : error.message);
      } finally {
        running = null;
        send.textContent = '发送到模型';
      }
    },
    'primary',
  );
  view.append(
    el(
      'p',
      '使用本机 Magpie 调试身份重放。自动重建传输头，忽略原查询参数和历史凭据。草稿仅保留在当前页面。',
    ),
    el('h3', '请求头 · JSON 数组'),
    headers,
    el('h3', '请求正文 · JSON'),
    body,
    line(
      button('还原', () => {
        drafts.delete(row.id);
        showTab('重放');
      }),
      compare,
      send,
    ),
    preview,
  );
}
function showTab(name) {
  if (!detail) return;
  if (tab === '重放' && name !== '重放' && detail.record.state === 'pending') {
    tab = name;
    return select(selected);
  }
  tab = name;
  $('tabs').replaceChildren(...tabs.map((t) => button(t, () => showTab(t), t === name ? 'chosen' : '')));
  const view = $('view');
  view.replaceChildren();
  view.scrollTop = 0;
  const { record: row, previous, analysis } = detail;
  const request = row.request;
  if (name === '请求头') return headerView(view, request);
  if (name === '响应') return responseView(view, row);
  if (name === '对比') return diffView(view, row, previous, analysis);
  if (request.note || !request.body) {
    view.append(el('p', request.note || '没有正文'));
    return;
  }
  if (name === '正文') return jsonView(view, request.body);
  if (name === '上下文') return contextView(view, row, analysis);
  if (name === '工具') return toolsView(view, row, analysis);
  if (name === '重放') return replayView(view, row);
}
async function remove(id) {
  if (!(await ask(id ? '删除这条本地记录？' : '清空全部本地记录和当前草稿？', '确认删除'))) return;
  await api('delete', id ? { id } : { clear: true });
  if (id) drafts.delete(id);
  else drafts.clear();
  baseline = '';
  await loadRows();
}
function endpoint(root = false) {
  return 'http://127.0.0.1:' + status.capturePort + (root ? '' : '/v1');
}
function updateListener(ready) {
  $('listener').textContent = ready ? '本地入口' : '入口不可用';
  $('listener').classList.toggle('ready', ready);
  for (const id of ['address', 'copyBase', 'copyRoot', 'copySettings', 'copyAnthropic', 'record']) {
    $(id).disabled = !ready;
  }
}
function warn(text) {
  $('warning').hidden = !text;
  $('warning').textContent = text;
}
async function refresh() {
  try {
    status = await api('status');
    warn(status.issue || (status.dropped ? '写入失败 ' + status.dropped + ' 次，请检查磁盘空间' : ''));
    updateListener(!status.issue);
    $('settings').disabled = false;
    $('base').textContent = $('copyBase').textContent = endpoint();
    $('copyRoot').textContent = endpoint(true);
    $('record').textContent = status.recording ? '暂停录制' : '开始录制';
    $('record').title = status.recording ? '暂停保存新请求，继续转发' : '仅录制手动接入此入口的模型请求';
    $('record').className = status.recording ? 'stop' : 'primary';
    $('route').textContent = '→ Magpie :' + status.gatewayPort;
    if (revision !== status.revision) {
      const current = status.revision;
      await loadRows();
      revision = current;
    }
  } catch (error) {
    updateListener(false);
    $('settings').disabled = true;
    warn(error.message);
  }
}
$('record').onclick = async () => {
  await api('config', { recording: !status.recording });
  await refresh();
};
$('address').onclick = $('copyBase').onclick = $('copySettings').onclick = () => copy(endpoint());
$('copyRoot').onclick = $('copyAnthropic').onclick = () => copy(endpoint(true));
$('search').oninput = () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    filter = $('search').value;
    pageCount = 1;
    loadRows();
  }, 280);
};
$('session').onchange = () => {
  baseline = '';
  select(visible()[0]?.id);
};
$('more').onclick = () => {
  pageCount++;
  loadRows();
};
$('clear').onclick = () => remove();
$('settings').onclick = () => {
  if (!status) return;
  $('extra').value = status.extra.join(', ');
  $('environment').textContent =
    endpoint(true) + ' ' + $('route').textContent + ' · ' + status.folder;
  $('options').showModal();
};
$('cancel').onclick = () => $('options').close();
$('save').onclick = async () => {
  await api('config', { recording: status.recording, extra: $('extra').value.split(/[,，]/) });
  $('options').close();
  await refresh();
};
async function poll() {
  if (!document.hidden) await refresh();
  setTimeout(poll, 1600);
}
poll();
