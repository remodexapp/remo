import {getWalletSession, subscribeWallet} from './wallet-session.js';
import {hexlify, toUtf8Bytes} from './vendor/ethers-6.17.0.js';

const money = new Intl.NumberFormat('en-US', {style:'currency', currency:'USD', maximumFractionDigits:4});
const numeric = value => typeof value === 'number' && Number.isFinite(value);
const date = value => {
  if (!value) return 'unavailable';
  const d = new Date(typeof value === 'number' && value < 1e12 ? value * 1000 : value);
  return Number.isNaN(d.getTime()) ? 'unavailable' : d.toLocaleString('en-US');
};
const el = (tag, text) => { const node = document.createElement(tag); node.textContent = text; return node; };

export function mountRadarBenefits(root) {
  if (!root || root.dataset.mounted) return;
  root.dataset.mounted = 'true';
  root.innerHTML = `
    <div class="section-head"><h2 id="radar-benefits-heading">Holder Radar tools</h2><a class="docs-inline-link" href="#docs/holder-benefits">View benefits</a></div>
    <p class="radar-note">Hold 1M for advanced filters, 3 alerts and 60 data requests/hour. Hold 5M for 50 alerts, 300 requests/hour, batch alerts and CSV export.</p>
    <div class="radar-benefit-access"><p data-access role="status">Connect your wallet to verify holder access.</p><div class="radar-actions"><button type="button" class="primary" data-verify>Connect wallet</button><button type="button" class="secondary" data-logout hidden>End Radar session</button></div></div>
    <p class="radar-note" data-quota></p>
    <p class="radar-benefit-message" data-message role="status" aria-live="polite"></p>
    <form data-filters><fieldset disabled><legend>Market filters</legend><div class="radar-benefit-fields">
      <label>Minimum absolute spread (%)<input name="minSpread" type="number" step="any" min="0" placeholder="Any"></label>
      <label>Direction<select name="direction"><option value="any">Premium or discount</option><option value="premium">Premium</option><option value="discount">Discount</option></select></label>
      <label>Minimum U.S. price ($)<input name="minPrice" type="number" step="any" min="0" placeholder="Any"></label>
      <label>Maximum U.S. price ($)<input name="maxPrice" type="number" step="any" min="0" placeholder="Any"></label>
      <label>Quote freshness (minutes)<input name="freshMinutes" type="number" min="1" max="1440" value="15" required></label>
      <label>Symbols, comma separated<input name="symbols" placeholder="NVDA,AAPL" maxlength="350" autocapitalize="characters" spellcheck="false"></label>
    </div><div class="radar-actions"><button class="primary" type="submit">Load filtered data</button><button class="secondary" type="button" data-export disabled>Download CSV (Core)</button></div></fieldset></form>
    <p class="radar-note" data-data-status>No holder data loaded. Each load or CSV export uses one hourly request.</p>
    <div class="table-wrap radar-benefit-table" tabindex="0" role="region" aria-label="Filtered Radar results"><table><caption class="sr-only">Filtered Radar data</caption><thead><tr><th scope="col">Stock</th><th scope="col">U.S. quote (USD)</th><th scope="col">Quote time</th><th scope="col">Settlement ref. (USDC)</th><th scope="col">Reference expiry</th><th scope="col">Spread</th><th scope="col">Availability</th></tr></thead><tbody data-rows></tbody></table></div>
    <div class="radar-benefit-alerts"><h3>Persistent alerts</h3><p class="radar-note">Checked on the server every 30 seconds, even with your browser closed. Only sources within 15 minutes can trigger an alert. Alerts trigger once.</p>
    <form data-alert-form><fieldset disabled><legend class="sr-only">Create an alert</legend><div class="radar-benefit-fields">
      <label>Symbols, comma separated<input name="symbols" placeholder="NVDA" maxlength="350" required autocapitalize="characters" spellcheck="false" aria-describedby="radar-batch-help"></label>
      <label>Metric<select name="metric"><option value="price">U.S. price (USD)</option><option value="spread">Settlement spread (%)</option></select></label>
      <label>Condition<select name="condition"><option value="above">Above</option><option value="below">Below</option></select></label>
      <label>Threshold<input name="threshold" type="number" step="any" required placeholder="Enter value"></label>
    </div><p class="radar-note" id="radar-batch-help">Mid: one symbol per request. Core: up to 35 listed symbols per request.</p><button class="primary" type="submit">Create alert</button></fieldset></form>
    <div class="radar-benefit-access"><p class="radar-note" data-alert-count>Verify access to manage alerts.</p><button class="secondary" type="button" data-notifications>Enable browser notifications</button></div>
    <ul class="radar-benefit-list" data-alert-list aria-label="Your alerts"></ul>
    <h3>Recent triggers</h3><p class="radar-note">Recorded hits appear here when you return. Browser notifications need this page open.</p><ul class="radar-benefit-list" data-events aria-label="Recent alert triggers"></ul></div>
    <details class="radar-benefit-api"><summary>Developer access and quota</summary><p>After verifying your wallet here, use same-origin cookie authentication. No API key is needed. Sessions expire after one hour and the server rechecks your holder balance. Mid allows 60 data requests/hour; Core allows 300. Data and CSV requests share the quota; alert management and session checks do not count.</p><pre><code>fetch('/api/radar/data?symbols=NVDA&amp;minSpread=1', {
  credentials: 'same-origin'
}).then(async response =&gt; {
  if (!response.ok) throw new Error(await response.text());
  return response.json();
});</code></pre><p>GET /api/radar/session reports tier, limits, usage and reset time. GET /api/radar/data accepts minSpread (absolute %), direction (any, premium, discount), minPrice, maxPrice, freshMinutes (1–1440) and comma-separated symbols. Core can use GET /api/radar/export with the same filters for CSV. GET /api/radar/alerts lists alerts and events. POST /api/radar/alerts accepts {symbols, metric, condition, threshold}; DELETE /api/radar/alerts/:id removes an alert. A 401 requires verification again; a 403 means the current tier cannot use that feature; a 429 means the hourly quota is exhausted.</p></details>`;
  const $ = selector => root.querySelector(selector);
  const filters = $('[data-filters]'), alertForm = $('[data-alert-form]');
  let session = null, visible = false, busy = false, syncing = false, revision = 0;
  let walletKey = '', seen = null;
  const message = (text = '', error = false) => { $('[data-message]').textContent = text; $('[data-message]').toggleAttribute('data-error', error); };
  const currentKey = () => { const w = getWalletSession(); return w ? `${w.account.toLowerCase()}:${w.chainId}` : ''; };
  const authenticated = () => Boolean(session && getWalletSession()?.account.toLowerCase() === session.address?.toLowerCase());
  const entitled = () => authenticated() && Number(session.limits?.apiHourly) > 0;
  function clearPrivate() {
    session = null; seen = null;
    $('[data-rows]').replaceChildren(); $('[data-alert-list]').replaceChildren(); $('[data-events]').replaceChildren();
    $('[data-data-status]').textContent = 'No holder data loaded. Each load or CSV export uses one hourly request.';
    $('[data-alert-count]').textContent = 'Verify access to manage alerts.';
  }
  function render() {
    const valid = authenticated(), enabled = entitled();
    const wallet = getWalletSession();
    $('[data-verify]').textContent = !wallet ? 'Connect wallet' : valid ? 'Recheck access' : 'Verify holder access';
    $('[data-verify]').disabled = busy;
    $('[data-logout]').hidden = !valid; $('[data-logout]').disabled = busy;
    $('[data-access]').textContent = valid
      ? `${({base:'Base',mid:'Mid',core:'Core'})[session.tier] || 'Base'} access · ${session.address.slice(0,6)}…${session.address.slice(-4)}${session.tokenConfigured ? '' : ' · Token not launched; Base applies.'}`
      : wallet ? 'Sign a login message to verify your balance. Signing is free.' : 'Connect your wallet to verify holder access.';
    $('[data-quota]').textContent = valid ? `${session.usage?.used ?? 0} / ${session.usage?.limit ?? session.limits?.apiHourly ?? 0} data requests used · Resets ${date(session.usage?.resetsAt)}` : '';
    filters.querySelector('fieldset').disabled = busy || !enabled;
    alertForm.querySelector('fieldset').disabled = busy || !enabled;
    $('[data-export]').disabled = busy || !enabled || !session.limits?.export;
    $('[data-notifications]').disabled = !enabled || !('Notification' in window) || Notification.permission === 'denied';
    $('[data-notifications]').textContent = !('Notification' in window) ? 'Notifications unavailable' : Notification.permission === 'granted' ? 'Browser notifications enabled' : Notification.permission === 'denied' ? 'Notifications blocked in browser' : 'Enable browser notifications';
  }
  async function api(path, options = {}, epoch = revision) {
    const response = await fetch('/api/radar' + path, {credentials:'same-origin', cache:'no-store', ...options, headers:{...(options.body ? {'Content-Type':'application/json'} : {}), ...options.headers}});
    if (epoch !== revision) throw new Error('Wallet changed. Verify holder access again.');
    if (!response.ok) {
      let body; try { body = await response.json(); } catch {}
      if (response.status === 401) { clearPrivate(); render(); }
      if (response.status === 403 && session) {
        session = {...session, tier:'base', limits:{alerts:0,apiHourly:0,batch:false,export:false}};
        $('[data-rows]').replaceChildren(); $('[data-alert-list]').replaceChildren(); $('[data-events]').replaceChildren(); render();
      }
      const fallback = ({401:'Your Radar session expired. Verify holder access again.',403:'Your current holder tier cannot use this feature.',429:'Hourly quota reached. Wait until the reset time.',503:'Radar data is warming up. Try again shortly.'})[response.status] || 'Radar request failed. Try again.';
      throw new Error(typeof body?.error === 'string' ? body.error : typeof body?.message === 'string' ? body.message : fallback);
    }
    return response;
  }
  async function refreshSession(epoch = revision) {
    const next = await (await api('/session', {}, epoch)).json();
    if (epoch !== revision) return;
    if (next.address?.toLowerCase() !== getWalletSession()?.account.toLowerCase()) { clearPrivate(); render(); return; }
    session = next; render();
  }
  function symbolsFor(value) { return [...new Set(value.toUpperCase().split(/[\s,]+/).filter(Boolean))]; }
  function params(data) {
    const query = new URLSearchParams();
    for (const [key, value] of data) if (String(value).trim()) query.set(key, key === 'symbols' ? symbolsFor(value).join(',') : value);
    const min = data.get('minPrice'), max = data.get('maxPrice');
    if (min !== '' && max !== '' && Number(min) > Number(max)) throw new Error('Minimum price must not exceed maximum price.');
    return query;
  }
  async function action(work) {
    if (busy) return;
    busy = true; message(); render();
    const epoch = revision;
    try { await work(epoch); } catch (error) { if (epoch === revision) message(error.message || 'Could not complete this request.', true); }
    finally { busy = false; render(); }
  }
  function renderAlerts(payload) {
    const alerts = Array.isArray(payload.alerts) ? payload.alerts : [], events = Array.isArray(payload.events) ? payload.events : [];
    $('[data-alert-count]').textContent = `${alerts.filter(a => a.status === 'active').length} / ${session?.limits?.alerts ?? 0} active alerts. Delete triggered alerts and create new ones to rearm.`;
    $('[data-alert-list]').replaceChildren(...alerts.map(alert => {
      const li = el('li',''), text = el('span', `${alert.symbol} · ${alert.metric === 'price' ? 'U.S. price' : 'Spread'} ${alert.condition} ${alert.threshold}${alert.metric === 'price' ? ' USD' : '%'} · ${alert.status}${alert.triggeredAt ? ' ' + date(alert.triggeredAt) : ''}`);
      const remove = el('button','Delete'); remove.type = 'button'; remove.className = 'secondary'; remove.setAttribute('aria-label',`Delete ${alert.symbol} alert`);
      remove.onclick = () => { void action(async epoch => { await api('/alerts/' + encodeURIComponent(alert.id), {method:'DELETE'}, epoch); await refreshAlerts(epoch); }); };
      li.append(text,remove); return li;
    }));
    if (!alerts.length) $('[data-alert-list]').append(el('li','No alerts yet. Choose a symbol, metric and threshold above.'));
    $('[data-events]').replaceChildren(...events.slice(0,30).map(event => el('li', `${event.symbol} · ${event.metric === 'price' ? 'U.S. price' : 'Spread'} ${event.condition} ${event.threshold} · Hit ${event.value}${event.metric === 'price' ? ' USD' : '%'} · ${date(event.at)}`)));
    if (!events.length) $('[data-events]').append(el('li','No triggers recorded yet.'));
    if (seen && 'Notification' in window && Notification.permission === 'granted') {
      for (const event of events) if (!seen.has(event.id)) {
        const value = typeof event.at === 'number' && event.at < 1e12 ? event.at * 1000 : new Date(event.at).getTime();
        if (Date.now() - value <= 120000 && value <= Date.now()) {
          try { new Notification('REMO Radar alert', {body:`${event.symbol}: ${event.metric} ${event.condition} ${event.threshold}. Observed ${event.value}.`, tag:String(event.id)}); } catch {}
        }
      }
    }
    seen = new Set(events.map(event => event.id));
  }
  async function refreshAlerts(epoch = revision) {
    if (!entitled()) return;
    const payload = await (await api('/alerts', {}, epoch)).json();
    if (epoch === revision && entitled()) renderAlerts(payload);
  }
  async function sync() {
    if (!visible || document.hidden || !getWalletSession() || busy || syncing) return;
    syncing = true;
    const epoch = revision;
    try { await refreshSession(epoch); await refreshAlerts(epoch); }
    catch (error) { if (epoch === revision && !error.message.includes('expired')) message(error.message, true); }
    finally { syncing = false; }
  }
  $('[data-verify]').onclick = () => {
    if (!getWalletSession()) { document.querySelector('#wallet')?.click(); return; }
    void action(async epoch => {
      if (authenticated()) { await refreshSession(epoch); await refreshAlerts(epoch); return; }
      const wallet = getWalletSession(), key = currentKey();
      const challenge = await (await api('/challenge', {method:'POST', body:JSON.stringify({address:wallet.account})}, epoch)).json();
      if (epoch !== revision || key !== currentKey()) return;
      const signature = await wallet.provider.request({method:'personal_sign', params:[hexlify(toUtf8Bytes(challenge.message)),wallet.account]});
      if (epoch !== revision || key !== currentKey()) return;
      const next = await (await api('/session', {method:'POST',body:JSON.stringify({id:challenge.id,signature})}, epoch)).json();
      if (epoch !== revision) return;
      if (next.address?.toLowerCase() !== wallet.account.toLowerCase()) throw new Error('Session wallet mismatch. Verify again.');
      session = next; render(); await refreshAlerts(epoch);
      message(entitled() ? 'Holder access verified.' : 'Base access verified. Mid and Core tools require an eligible token balance.');
    });
  };
  $('[data-logout]').onclick = () => { void action(async epoch => { await api('/session', {method:'DELETE'}, epoch); revision++; clearPrivate(); message('Radar session ended.'); }); };
  filters.onsubmit = event => { event.preventDefault(); const values=new FormData(filters); void action(async epoch => {
    const query = params(values); $('[data-data-status]').textContent = 'Loading filtered data…';
    const payload = await (await api('/data?' + query, {}, epoch)).json();
    if (epoch !== revision) return;
    $('[data-rows]').replaceChildren(...(payload.rows || []).map(row => {
      const tr = document.createElement('tr');
      for (const value of [row.symbol + (row.name ? ' · ' + row.name : ''),numeric(row.underlying) ? money.format(row.underlying) + (row.underlyingSource ? ' · ' + row.underlyingSource : '') : 'Unavailable',date(row.underlyingAsOf),numeric(row.reference) ? row.reference.toLocaleString('en-US',{maximumFractionDigits:6}) : 'Unavailable',date(row.referenceExpires),numeric(row.spreadPct) ? `${row.spreadPct > 0 ? '+' : ''}${row.spreadPct.toFixed(2)}%` : 'Unavailable',row.available ? 'Available' : row.reason || 'Source unavailable']) tr.append(el('td',value));
      return tr;
    }));
    $('[data-data-status]').textContent = `${payload.rows?.length ?? 0} matching stocks · Updated ${date(payload.asOf)}. Quotes and references may be recorded at different times.`;
    await refreshSession(epoch);
  }); };
  $('[data-export]').onclick = () => { if (!filters.reportValidity()) return; const values=new FormData(filters); void action(async epoch => {
    const response = await api('/export?' + params(values), {}, epoch), blob = await response.blob();
    if (epoch !== revision) return;
    const url = URL.createObjectURL(blob), link = document.createElement('a');
    link.href = url; link.download = 'remo-radar.csv'; document.body.append(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
    message('CSV download started.'); await refreshSession(epoch);
  }); };
  alertForm.onsubmit = event => { event.preventDefault(); const form=new FormData(alertForm); void action(async epoch => {
    const symbols = symbolsFor(form.get('symbols')), threshold = Number(form.get('threshold'));
    if (!symbols.length || symbols.length > (session?.limits?.batch ? 35 : 1)) throw new Error(session?.limits?.batch ? 'Choose 1 to 35 listed symbols.' : 'Mid accepts one symbol per alert request.');
    if (!Number.isFinite(threshold) || (form.get('metric') === 'price' && threshold <= 0)) throw new Error('Enter a valid threshold. U.S. price must be greater than zero.');
    await api('/alerts', {method:'POST',body:JSON.stringify({symbols,metric:form.get('metric'),condition:form.get('condition'),threshold})}, epoch);
    await refreshAlerts(epoch); message('Alert created. It will trigger once when fresh sources meet the condition.');
  }); };
  $('[data-notifications]').onclick = async () => {
    if (!('Notification' in window)) return;
    try { const result = await Notification.requestPermission(); message(result === 'granted' ? 'Browser notifications enabled while this Radar page is open.' : 'Permission not granted. Triggers remain available here.'); } catch { message('Browser notifications are unavailable. Triggers remain available here.', true); }
    render();
  };
  const unsubscribe = subscribeWallet(() => {
    const next = currentKey();
    if (next === walletKey) return;
    const previous = walletKey; walletKey = next; revision++; clearPrivate(); message(); render();
    if (previous) void fetch('/api/radar/session', {method:'DELETE',credentials:'same-origin'}).catch(() => {});
    else void sync();
  });
  const observer = new IntersectionObserver(entries => { visible = entries.some(entry => entry.isIntersecting); if (visible) void sync(); });
  observer.observe(root);
  const interval = setInterval(() => { void sync(); }, 30000);
  const onVisibility = () => { if (!document.hidden) void sync(); };
  document.addEventListener('visibilitychange', onVisibility);
  render();
  return () => { revision++; clearInterval(interval); observer.disconnect(); unsubscribe(); document.removeEventListener('visibilitychange',onVisibility); };
}
