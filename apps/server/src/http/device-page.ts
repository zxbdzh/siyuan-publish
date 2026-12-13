// 作者后台共用浅色基线：设备页是基准，其余管理页只补自己的局部样式。
// 放在设备页导出，避免为几行共用样式新增模块或让三个页面各抄一份。
export const adminCss = `
:root { --bg: #f7f7f5; --panel: #fff; --line: #e4e4e0; --text: #171717; --muted: #5c5c56; --accent: #2563eb; --ok: #17803d; --warn: #984309; --danger: #b42318; }
* { box-sizing: border-box; }
[hidden] { display: none !important; }
body { margin: 0; background: var(--bg); color: var(--text); font: 13px/1.45 "Segoe UI", "PingFang SC", "Microsoft YaHei UI", sans-serif; }
header { display: flex; align-items: center; min-height: 40px; padding: 0 24px; background: var(--panel); border-bottom: 1px solid var(--line); }
a { color: var(--accent); }
main { max-width: 768px; padding: 20px 24px; margin: auto; }
h1 { font-size: 18px; margin: 0 0 4px; overflow-wrap: anywhere; }
h2 { font-size: 15px; margin: 0; }
p { margin: 8px 0; }
.help, .muted { color: var(--muted); }
section { border-top: 1px solid var(--line); padding-top: 12px; margin-top: 20px; }
form { margin-top: 8px; }
input, button { min-height: 32px; border: 1px solid var(--line); border-radius: 6px; padding: 0 10px; font: inherit; background: var(--panel); color: inherit; }
button { cursor: pointer; }
button:disabled { cursor: default; opacity: .6; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.primary { background: var(--accent); color: var(--panel); border-color: var(--accent); }
.danger { color: var(--danger); }
.actions { display: flex; justify-content: flex-end; gap: 8px; }
.table { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; text-align: left; }
th, td { height: 40px; padding: 4px 8px; border-bottom: 1px solid var(--line); overflow-wrap: anywhere; }
th { color: var(--muted); font-size: 11px; }
th:nth-child(n+3), td:nth-child(n+3) { white-space: nowrap; }
@media (max-width: 480px) {
  /* 手机阅读距离更远，正文与表头一起放大，避免表头仍停留在桌面的小字号。 */
  body { font-size: 15px; }
  th { font-size: 13px; }
  header, main { padding-inline: 16px; }
  input, button { min-height: 2.75rem; }
  /* 窄屏列宽不足会把设备名和平台压成竖排；让表格保持可读宽度并在容器内横向滚动。 */
  table { min-width: 34rem; }
}
`;

const deviceCss = `
form, .section-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.section-head { justify-content: space-between; }
input { width: 120px; font-family: ui-monospace, monospace; }
.preview { padding: 8px 0; }
.permission { display: flex; align-items: center; flex-wrap: wrap; gap: .4rem; padding-block: .25rem; }
.permission span { min-width: 10rem; }
main { max-width: 960px; }
th, td { min-width: 5rem; }
@media (max-width: 760px) {
  .table table, .table tbody { display: block; min-width: 0; }
  .table thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  .table tr { display: grid; grid-template-columns: 1fr auto; align-items: center; gap: .25rem .5rem;
    border-top: 1px solid var(--line); padding-block: .9rem; }
  .table td { display: block; height: auto; white-space: normal; min-width: 0; border: 0; padding: 0; }
  .table td:first-child { font-weight: 600; font-size: 1rem; }
  .table td:nth-child(2), .table td:nth-child(3) { color: var(--muted); }
  .table td:nth-child(n+3) { grid-column: 1 / -1; }
  .table td:last-child { display: flex; flex-wrap: wrap; gap: .4rem; margin-top: .5rem; }
  .permission { padding-block: .55rem; }
  .permission span { flex: 1 1 10rem; }
  .permission button { min-block-size: 2.75rem; }
}
`;

export function deviceManagementPage(nonce: string): string {
  return `<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>设备授权与管理</title>
<style nonce="${nonce}">${adminCss}${deviceCss}</style>
<header><a href="/admin">返回作者管理</a></header>
<main>
<h1>设备授权与管理</h1>
<p class="help">输入思源插件显示的八位短码，核对设备后再授权。</p>
<section aria-label="授权设备">
<form id="lookup">
  <label for="user-code">设备短码</label>
  <input id="user-code" autocomplete="off" spellcheck="false" maxlength="9" required>
  <button id="lookup-button" type="submit">核对设备</button>
</form>
<div class="preview" id="preview" hidden>
  <p id="device-detail"></p>
  <button class="primary" id="approve" type="button">确认授权</button>
</div>
<p id="pairing-status" role="status"></p>
</section>
<section aria-labelledby="device-list-title">
<div class="section-head"><h2 id="device-list-title">已授权设备</h2><button id="refresh" type="button">刷新列表</button></div>
<p class="help">仅批准你在插件中发起的申请。请核对设备、权限和编号，申请 10 分钟内有效。撤回单项权限不影响手动发布。</p>
<div class="table"><table>
<thead><tr><th scope="col">设备</th><th scope="col">平台</th><th scope="col">状态</th><th scope="col">管理权限</th><th scope="col">操作</th></tr></thead>
<tbody id="devices"></tbody>
</table></div>
<p class="muted" id="list-status" role="status"></p>
</section>
</main>
<script nonce="${nonce}">
const codeField = document.querySelector('#user-code');
const preview = document.querySelector('#preview');
const pairingStatus = document.querySelector('#pairing-status');
const listStatus = document.querySelector('#list-status');
const lookupButton = document.querySelector('#lookup-button');
const approveButton = document.querySelector('#approve');
const refreshButton = document.querySelector('#refresh');
let checkedDevice;
let watchGeneration = 0;

async function watchClaim({ code, expiresAt }, generation) {
  // 按本次短码跟踪，列表里已有同名设备也不能算作领取成功。
  while (generation === watchGeneration) {
    try {
      const result = await api('/api/auth/device/status', { userCode: code });
      if (generation !== watchGeneration) return;
      if (result.state === 'revoked') {
        pairingStatus.textContent = '这次授权已撤销，可以在插件里重新绑定。';
        await refresh();
        return;
      }
      if (result.state === 'claimed') {
        pairingStatus.textContent = '插件已领取授权。';
        await refresh();
        return;
      }
      pairingStatus.textContent = '已授权，等待思源插件领取。';
    } catch (error) {
      if (generation !== watchGeneration) return;
      if ([401, 403, 404].includes(error.status)) {
        pairingStatus.textContent = error.message;
        return;
      }
      pairingStatus.textContent = '暂时无法读取领取状态，正在重试。';
    }
    if (Date.now() >= expiresAt) {
      pairingStatus.textContent = '等待领取超时，可刷新设备列表核对结果。';
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}

async function api(url, payload) {
  const options = { signal: AbortSignal.timeout(8000), ...(payload === undefined ? {} : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload)
  }) };
  const response = await fetch(url, options);
  if (response.status === 401) throw Object.assign(new Error('登录已过期，请返回作者管理重新登录。'), { status: 401 });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.message || '请求未完成，请重试。'), { status: response.status });
  return result.data;
}

async function refresh(successMessage = '') {
  refreshButton.disabled = true;
  try {
    const devices = await api('/api/devices');
    const rows = devices.map((device) => {
      const row = document.createElement('tr');
      const status = device.revokedAt !== null ? '已撤销' : device.autoPublish ? '已授权 · 自动发布' : '已授权';
      for (const text of [device.name, device.platform, status]) {
        row.insertCell().textContent = text;
      }
      const grants = row.insertCell();
      if (!device.permissions.length) { grants.textContent = '无管理权限'; grants.className = 'muted'; }
      for (const entry of device.permissions) {
        const line = document.createElement('div'), label = document.createElement('span');
        line.className = 'permission';
        const name = { comments: '留言管理', stats: '访问统计', topics: '专题与推荐' }[entry.scope];
        const code = entry.id.slice(0,8).toUpperCase();
        label.textContent = name + (entry.approved ? ' · 已批准' : ' · ' + code);
        line.append(label);
        function control(text,decision) {
          const btn = document.createElement('button'); btn.type = 'button'; btn.textContent = text;
          btn.setAttribute('aria-label', text + '「' + device.name + '」的' + name);
          if (decision === 'approve') btn.className = 'primary';
          btn.onclick = async () => {
            if (!confirm(text + '「' + device.name + '」的' + name + '权限？申请编号 ' + code)) return;
            btn.disabled = true;
            try {
              await api('/api/devices/' + encodeURIComponent(device.id) + '/management', { id: entry.id, decision });
              await refresh(name + '权限已' + text + '。');
            } catch (error) { listStatus.textContent = error.message; btn.disabled = false; }
          };
          line.append(btn);
        }
        if (!entry.approved) control('批准','approve');
        control(entry.approved ? '撤回' : '拒绝','revoke');
        grants.append(line);
      }
      const action = row.insertCell();
      if (device.revokedAt === null) {
        if (!device.autoPublish && !device.mobile) {
          const autoButton = document.createElement('button');
          autoButton.type = 'button';
          autoButton.textContent = '设为自动发布';
          autoButton.addEventListener('click', async () => {
            if (!confirm('将「' + device.name + '」设为自动发布设备？切换后需在该设备下次发布时确认内容差异。')) return;
            autoButton.disabled = true;
            try {
              await api('/api/devices/' + encodeURIComponent(device.id) + '/auto-publish', {});
              // 提示随刷新结果一起写入，列表加载失败时保留错误信息。
              await refresh('已设为自动发布设备，请在该设备下次发布时确认差异。');
            } catch (error) {
              listStatus.textContent = error.message;
              autoButton.disabled = false;
            }
          });
          action.append(autoButton, document.createTextNode(' '));
        }
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'danger';
        button.textContent = '撤销设备授权';
        button.addEventListener('click', async () => {
          if (!confirm('撤销「' + device.name + '」的授权？此设备将无法继续发布。')) return;
          button.disabled = true;
          try {
            await api('/api/devices/' + encodeURIComponent(device.id) + '/revoke', {});
            await refresh();
          } catch (error) {
            listStatus.textContent = error.message;
            button.disabled = false;
          }
        });
        action.append(button);
      }
      return row;
    });
    document.querySelector('#devices').replaceChildren(...rows);
    listStatus.textContent = successMessage || (devices.length ? '' : '设备领取授权后会出现在这里。');
  } catch (error) {
    listStatus.textContent = error.message;
  } finally {
    refreshButton.disabled = false;
  }
}

codeField.addEventListener('input', () => {
  checkedDevice = undefined;
  preview.hidden = true;
  pairingStatus.textContent = '';
});
document.querySelector('#lookup').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (lookupButton.disabled) return;
  const code = codeField.value.trim();
  checkedDevice = undefined;
  preview.hidden = true;
  pairingStatus.textContent = '';
  lookupButton.disabled = true;
  try {
    const device = await api('/api/auth/device/preview', { userCode: code });
    // 输入在查询期间发生变化时，丢弃旧短码对应的结果。
    if (codeField.value.trim() !== code) return;
    checkedDevice = { code, expiresAt: device.expiresAt };
    document.querySelector('#device-detail').textContent = device.name + ' · ' + device.platform;
    pairingStatus.textContent = '等待确认授权。';
    preview.hidden = false;
    approveButton.focus();
  } catch (error) {
    if (codeField.value.trim() === code) pairingStatus.textContent = error.message;
  } finally {
    lookupButton.disabled = false;
  }
});
approveButton.addEventListener('click', async () => {
  if (!checkedDevice) return;
  approveButton.disabled = codeField.disabled = lookupButton.disabled = true;
  try {
    const current = checkedDevice;
    await api('/api/auth/device/approve', { userCode: current.code });
    checkedDevice = undefined;
    codeField.value = '';
    preview.hidden = true;
    pairingStatus.textContent = '已授权，等待思源插件领取。';
    void watchClaim(current, ++watchGeneration);
    codeField.focus();
  } catch (error) {
    pairingStatus.textContent = error.message;
  } finally {
    approveButton.disabled = codeField.disabled = lookupButton.disabled = false;
    if (preview.hidden) codeField.focus();
  }
});
refreshButton.addEventListener('click', () => void refresh());
void refresh();
</script>
</html>`;
}
