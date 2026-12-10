import {chainId as targetChainId, walletNetwork} from './chain-config.js'
import {getAddress, hexlify, toUtf8Bytes, verifyMessage} from './vendor/ethers-6.17.0.js';

const brands = [
  {id:'phantom', name:'Phantom', rdns:['app.phantom','com.phantom']},
  {id:'bitget', name:'Bitget Wallet', rdns:['com.bitget.wallet','com.bitkeep.wallet','com.bitget.web3'], aliases:['bitkeep','bitkeep wallet','bitget']},
  {id:'okx', name:'OKX Wallet', rdns:['com.okex.wallet','com.okx.wallet'], aliases:['okx','okex wallet']},
  {id:'token-pocket', name:'TokenPocket', rdns:['pro.tokenpocket','pro.tokenpocket.wallet','com.tokenpocket.wallet','io.tokenpocket'], aliases:['token pocket','tokenpocket wallet']},
  {id:'metamask', name:'MetaMask', rdns:['io.metamask'], url:'https://metamask.io/download'},
  {id:'rabby', name:'Rabby', rdns:['io.rabby','io.rabby.wallet'], aliases:['rabby wallet'], url:'https://rabby.io/'},
  {id:'coinbase', name:'Coinbase Wallet', rdns:['com.coinbase.wallet'], aliases:['coinbase'], url:'https://wallet.coinbase.com/'},
  {id:'rainbow', name:'Rainbow', rdns:['me.rainbow'], aliases:['rainbow wallet'], url:'https://rainbow.me/download'},
  {id:'trust', name:'Trust Wallet', rdns:['com.trustwallet','com.trustwallet.app'], url:'https://trustwallet.com/download'},
  {id:'zerion', name:'Zerion', rdns:['io.zerion.wallet'], aliases:['zerion wallet'], url:'https://zerion.io/download'},
  {id:'backpack', name:'Backpack', rdns:['app.backpack'], aliases:['backpack wallet'], url:'https://backpack.app/download'},
];
const networkNames = new Map([
  [1,'Ethereum'], [10,'Optimism'], [56,'BNB Chain'], [137,'Polygon'], [99901,'Elysium'],
  [31337,'Local network'], [31338,'Local fork'], [42161,'Arbitrum One'], [8453,'Base'],
]);
const wallets = new Map();
const listeners = new Set();
let session = null;
let active = null;
let pending = null;
let switchVersion = 0;
let dialog;
let trigger;
let choosing = false;
let message = '';

class WalletFlowError extends Error {}

export function getWalletSession() { return session; }

export function subscribeWallet(listener) {
  listeners.add(listener);
  listener(session);
  return () => listeners.delete(listener);
}

function publish() {
  session = active ? Object.freeze({
    provider: active.wallet.provider, account: active.account, chainId: active.chainId,
    name: active.wallet.name, icon: active.wallet.icon,
  }) : null;
  for (const listener of listeners) listener(session);
  render();
}

function accountFrom(accounts) {
  const first = Array.isArray(accounts) ? accounts[0] : null;
  return typeof first === 'string' && /^0x[0-9a-f]{40}$/i.test(first) ? getAddress(first.toLowerCase()) : null;
}

function chainFrom(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^(0x[0-9a-f]+|\d+)$/i.test(value))) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function stopPending() {
  pending?.unbind();
  pending = null;
}

function clearActive(reason = '') {
  active?.unbind();
  active = null;
  message = reason;
  publish();
}

function watch(wallet) {
  const state = {wallet, account:null, chainId:null, chainVersion:0, changed:false};
  const accountChanged = accounts => {
    const next = accountFrom(accounts);
    if (pending === state && state.account && state.account !== next) state.changed = true;
    if (active === state && state.account !== next) {
      clearActive(next ? 'Account changed. Sign in with the new account.' : 'Wallet locked or disconnected.');
    }
  };
  const chainChanged = value => {
    const next = chainFrom(value);
    if (pending === state && state.chainId && state.chainId !== next) state.changed = true;
    if (active === state && state.chainId !== next) {
      state.chainVersion++;
      state.chainId = next;
      publish();
    }
  };
  const disconnected = () => {
    if (pending === state) {
      stopPending();
      message = wallet.name + ' disconnected. Open it and try again.';
      render();
    }
    if (active === state) clearActive('Wallet disconnected.');
  };
  const handlers = {accountsChanged:accountChanged, chainChanged, disconnect:disconnected};
  state.unbind = () => {
    for (const [event, handler] of Object.entries(handlers)) wallet.provider.removeListener?.(event, handler);
  };
  try {
    for (const [event, handler] of Object.entries(handlers)) wallet.provider.on?.(event, handler);
  } catch (error) {
    state.unbind();
    throw error;
  }
  return state;
}

function signInMessage(account, chainId, issuedAt, deadline) {
  const nonce = hexlify(crypto.getRandomValues(new Uint8Array(16))).slice(2);
  return [
    location.host + ' wants you to sign in with your Ethereum account:',
    account, '', 'Sign in to the REMO workspace. This only verifies wallet ownership and does not authorize a transaction.', '',
    'URI: ' + new URL('./', location.href).href,
    'Version: 1', 'Chain ID: ' + chainId, 'Nonce: ' + nonce,
    'Issued At: ' + new Date(issuedAt).toISOString(), 'Expiration Time: ' + new Date(deadline).toISOString(),
  ].join('\n');
}

async function connect(wallet) {
  if (pending) return;
  let state;
  let signing = false;
  try {
    state = pending = watch(wallet);
    message = 'Approve the connection in ' + wallet.name + '.';
    render();
    const {provider} = wallet;
    const accounts = await provider.request({method:'eth_requestAccounts'});
    if (pending !== state) return;
    state.account = accountFrom(accounts);
    if (!state.account) throw new WalletFlowError('Unlock ' + wallet.name + ' and select an account.');
    state.chainId = chainFrom(await provider.request({method:'eth_chainId'}));
    if (pending !== state) return;
    if (!state.chainId) throw new WalletFlowError('Could not read the wallet network.');
    const issuedAt = Date.now();
    const deadline = issuedAt + 300000;
    const challenge = signInMessage(state.account, state.chainId, issuedAt, deadline);
    signing = true;
    message = 'Sign the REMO login message in ' + wallet.name + '.';
    render();
    const signature = await provider.request({
      method:'personal_sign', params:[hexlify(toUtf8Bytes(challenge)), state.account],
    });
    if (pending !== state) return;
    let signer;
    try { signer = verifyMessage(challenge, signature); } catch {}
    if (signer !== state.account) throw new WalletFlowError('The signature could not be verified for this address. Choose a wallet account that supports message signing.');
    const [currentAccounts, currentChain] = await Promise.all([
      provider.request({method:'eth_accounts'}), provider.request({method:'eth_chainId'}),
    ]);
    if (pending !== state) return;
    if (state.changed || accountFrom(currentAccounts) !== state.account || chainFrom(currentChain) !== state.chainId) {
      throw new WalletFlowError('The wallet account or network changed during sign-in. Try again.');
    }
    if (Date.now() >= deadline) throw new WalletFlowError('The sign-in request expired. Try again.');
    active?.unbind();
    active = state;
    pending = null;
    publish();
    dismiss();
  } catch (error) {
    if (pending !== state && state) return;
    if (Number(error?.code) === 4001) message = signing ? 'Signature canceled. Choose a wallet to try again.' : 'Connection canceled.';
    else if (Number(error?.code) === -32002) message = 'A request is already open in ' + wallet.name + '.';
    else if (error instanceof WalletFlowError) message = error.message;
    else message = signing ? 'Could not sign in. Open your wallet and try again.' : 'Could not connect. Open your wallet and try again.';
  } finally {
    if (pending === state) stopPending();
    render();
  }
}

function brandFor(name, rdns) {
  const label = name.toLowerCase();
  return brands.find(brand => brand.rdns.includes(rdns)) ||
    brands.find(brand => brand.name.toLowerCase() === label || brand.aliases?.includes(label));
}

function register(provider, {name = '', rdns = '', uuid = '', icon = '', announced = false} = {}) {
  if (typeof provider?.request !== 'function') return;
  const previous = wallets.get(provider);
  if (previous && (previous.announced || !announced)) return;
  const brand = brandFor(name, rdns);
  const wallet = {
    provider, name:brand?.name || name || 'Browser wallet', brand, uuid, announced,
    icon:brand ? '' : icon,
    key:brand?.id || '',
  };
  wallets.set(provider, wallet);
  if (active?.wallet.provider === provider) {
    active.wallet = wallet;
    publish();
  } else {
    render();
  }
}

function detectedWallets() {
  const unique = new Map();
  for (const wallet of wallets.values()) {
    const key = wallet.key || wallet.uuid || wallet.provider;
    if (!unique.has(key) || (wallet.announced && !unique.get(key).announced)) unique.set(key,wallet);
  }
  const candidates = [...unique.values()];
  const named = candidates.filter(wallet => wallet.announced || wallet.name !== 'Browser wallet');
  return named.length ? named : candidates;
}

function legacyName(provider) {
  if (provider.isOkxWallet || provider.isOKExWallet || provider.isOKXWallet) return 'OKX Wallet';
  if (provider.isBitKeep || provider.isBitgetWallet) return 'Bitget Wallet';
  if (provider.isTokenPocket) return 'TokenPocket';
  if (provider.isRabby) return 'Rabby';
  if (provider.isCoinbaseWallet) return 'Coinbase Wallet';
  if (provider.isBraveWallet) return 'Brave Wallet';
  if (provider.isPhantom) return 'Phantom';
  if (provider.isTrust || provider.isTrustWallet) return 'Trust Wallet';
  if (provider.isRainbow) return 'Rainbow';
  if (provider.isZerion) return 'Zerion';
  if (provider.isBackpack) return 'Backpack';
  if (provider.isMetaMask) return 'MetaMask';
  return '';
}

function discover() {
  window.dispatchEvent(new Event('eip6963:requestProvider'));
  register(window.phantom?.ethereum, {name:'Phantom'});
  register(window.bitkeep?.ethereum || window.bitgetWallet?.ethereum, {name:'Bitget Wallet'});
  register(window.okxwallet?.ethereum || window.okxwallet, {name:'OKX Wallet'});
  register(window.tokenpocket?.ethereum || window.tokenPocket?.ethereum || window.tp?.ethereum, {name:'TokenPocket'});
  register(window.coinbaseWalletExtension, {name:'Coinbase Wallet'});
  register(window.trustwallet?.ethereum || window.trustwallet, {name:'Trust Wallet'});
  const injected = window.ethereum;
  const providers = Array.isArray(injected?.providers) && injected.providers.length ? injected.providers : [injected];
  for (const provider of providers) if (provider) register(provider, {name:legacyName(provider)});
}

window.addEventListener('eip6963:announceProvider', event => {
  const {info, provider} = event.detail || {};
  if (typeof info?.name !== 'string' || !info.name.trim()) return;
  const rdns = typeof info.rdns === 'string' ? info.rdns.trim().toLowerCase() : '';
  const uuid = typeof info.uuid === 'string' && /^[a-f0-9-]{36}$/i.test(info.uuid) ? info.uuid : '';
  const icon = typeof info.icon === 'string' && info.icon.length <= 131072 &&
    /^data:image\/(png|jpeg|webp|gif|svg\+xml)[;,]/i.test(info.icon) ? info.icon : '';
  register(provider, {name:info.name.trim().slice(0,100), rdns, uuid, icon, announced:true});
});
window.addEventListener('ethereum#initialized', discover);
window.addEventListener('pageshow', event => { if (event.persisted) discover(); });
window.addEventListener('pagehide', () => {
  dismiss();
  if (active) clearActive();
});
discover();

export async function switchWalletChain(chainId) {
  const state = active;
  if (!state) throw new Error('Sign in with a wallet first.');
  const id = chainFrom(chainId);
  if (!id) throw new Error('Invalid network ID.');
  const version = ++switchVersion;
  const isCurrent = () => active === state && switchVersion === version;
  try {
    await state.wallet.provider.request({
      method:'wallet_switchEthereumChain', params:[{chainId:'0x' + id.toString(16)}],
    });
  } catch (error) {
    if (Number(error.code) !== 4902 || id !== targetChainId || !isCurrent()) throw error;
    await state.wallet.provider.request({method:'wallet_addEthereumChain', params:[walletNetwork]});
    if (!isCurrent()) throw new Error('The wallet or network selection changed.');
    await state.wallet.provider.request({method:'wallet_switchEthereumChain', params:[{chainId:walletNetwork.chainId}]});
  }
  if (!isCurrent()) throw new Error('The wallet or network selection changed.');
  const chainVersion = state.chainVersion;
  try {
    const [accounts, chain] = await Promise.all([
      state.wallet.provider.request({method:'eth_accounts'}),
      state.wallet.provider.request({method:'eth_chainId'}),
    ]);
    if (!isCurrent()) throw new Error('The wallet or network selection changed.');
    if (accountFrom(accounts) !== state.account) {
      throw new Error('The wallet account changed. Sign in again.');
    }
    if (state.chainVersion === chainVersion) state.chainId = chainFrom(chain);
    publish();
  } catch (error) {
    if (isCurrent()) clearActive();
    throw error;
  }
  if (state.chainId !== id) throw new Error('Your wallet is still on a different network.');
  return session;
}

function walletIcon(source, className = 'wallet-option-icon') {
  const icon = document.createElement('span');
  icon.className = className;
  icon.setAttribute('aria-hidden','true');
  if (source) {
    const image = new Image();
    image.alt = '';
    image.src = source;
    image.onerror = () => image.remove();
    icon.append(image);
  }
  return icon;
}

function createDialog() {
  dialog = document.createElement('dialog');
  dialog.id = 'wallet-chooser';
  dialog.setAttribute('aria-labelledby','wallet-chooser-title');
  dialog.innerHTML = `
    <div class="wallet-dialog-head">
      <h2 id="wallet-chooser-title" tabindex="-1"></h2>
      <button type="button" data-wallet-close aria-label="Close wallet dialog">×</button>
    </div>
    <p data-wallet-status role="status"></p>
    <div data-wallet-list>
      <section aria-labelledby="wallet-detected-title">
        <h3 id="wallet-detected-title">Detected wallets</h3>
        <div data-wallet-detected></div>
      </section>
      <section data-wallet-recommended-section aria-labelledby="wallet-recommended-title">
        <h3 id="wallet-recommended-title">Recommended wallets</h3>
        <div data-wallet-recommended></div>
      </section>
    </div>
    <div data-wallet-details hidden>
      <div data-wallet-identity><strong></strong><span data-wallet-network></span></div>
      <div data-wallet-address><code></code><button type="button" class="secondary" data-wallet-copy>Copy address</button></div>
    </div>
    <div data-wallet-actions hidden>
      <button type="button" class="secondary" data-wallet-change>Change wallet</button>
      <button type="button" class="secondary" data-wallet-disconnect>Disconnect</button>
    </div>`;
  document.body.append(dialog);
  dialog.querySelector('[data-wallet-close]').onclick = dismiss;
  dialog.querySelector('[data-wallet-change]').onclick = () => {
    choosing = true;
    message = '';
    discover();
    render();
    dialog.querySelector('h2').focus();
  };
  dialog.querySelector('[data-wallet-copy]').onclick = async () => {
    const current = session;
    if (!current) return;
    let result;
    try {
      await navigator.clipboard.writeText(current.account);
      result = 'Address copied.';
    } catch {
      result = 'Could not copy automatically. Select and copy the address shown below.';
    }
    if (dialog.open && session === current) {
      message = result;
      render();
    }
  };
  dialog.querySelector('[data-wallet-disconnect]').onclick = () => {
    stopPending();
    clearActive();
    dismiss();
  };
  dialog.addEventListener('cancel', event => { event.preventDefault(); dismiss(); });
  let clickedOutside = false;
  dialog.addEventListener('pointerdown', event => { clickedOutside = isBackdrop(event); });
  dialog.addEventListener('click', event => { if (clickedOutside && isBackdrop(event)) dismiss(); });
}

function isBackdrop(event) {
  if (event.target !== dialog) return false;
  const rect = dialog.getBoundingClientRect();
  return event.clientX < rect.left || event.clientX >= rect.right || event.clientY < rect.top || event.clientY >= rect.bottom;
}

function optionFor(wallet, index) {
  const row = document.createElement('div');
  row.className = 'wallet-detected-row';
  const name = document.createElement('span');
  name.textContent = wallet.name;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'primary';
  button.dataset.walletOption = String(index);
  button.disabled = Boolean(pending);
  button.textContent = active?.wallet.provider === wallet.provider ? 'Reconnect' : 'Connect';
  button.setAttribute('aria-label',button.textContent + ' ' + wallet.name);
  button.onclick = () => { void connect(wallet); };
  row.append(walletIcon(wallet.icon), name, button);
  return row;
}

function installLink(brand) {
  const link = document.createElement('a');
  link.href = brand.url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.setAttribute('aria-label','Get ' + brand.name + ' from its official site');
  const text = document.createElement('span');
  text.textContent = brand.name;
  link.append(walletIcon(''), text);
  return link;
}

function render() {
  if (!dialog?.open) return;
  const pick = choosing || !session;
  dialog.querySelector('h2').textContent = pick ? 'Choose a wallet' : 'Connected wallet';
  const list = dialog.querySelector('[data-wallet-list]');
  const details = dialog.querySelector('[data-wallet-details]');
  list.hidden = !pick;
  details.hidden = pick;
  dialog.querySelector('[data-wallet-actions]').hidden = pick;
  if (pick) {
    const focused = document.activeElement?.dataset.walletOption;
    const available = detectedWallets();
    const detected = dialog.querySelector('[data-wallet-detected]');
    detected.replaceChildren(...available.map(optionFor));
    if (!available.length) {
      const empty = document.createElement('p');
      empty.className = 'wallet-empty';
      empty.textContent = 'No browser wallet detected. Install a wallet below or open REMO in your wallet browser.';
      detected.append(empty);
    }
    const installed = new Set(available.map(wallet => wallet.brand?.id));
    const recommended = brands.filter(brand => brand.url && !installed.has(brand.id));
    dialog.querySelector('[data-wallet-recommended-section]').hidden = !recommended.length;
    dialog.querySelector('[data-wallet-recommended]').replaceChildren(...recommended.map(installLink));
    if (focused) detected.querySelector('[data-wallet-option="' + focused + '"]:enabled')?.focus();
  } else {
    const identity = details.querySelector('[data-wallet-identity]');
    identity.querySelector('.wallet-option-icon')?.remove();
    identity.prepend(walletIcon(session.icon));
    identity.querySelector('strong').textContent = session.name;
    identity.querySelector('[data-wallet-network]').textContent = networkNames.get(session.chainId) ||
      (session.chainId ? 'Chain ID ' + session.chainId : 'Network unavailable');
    details.querySelector('code').textContent = session.account;
  }
  dialog.querySelector('[data-wallet-status]').textContent = message;
}

function dismiss() {
  stopPending();
  message = '';
  if (dialog?.open) {
    dialog.close();
    if (trigger?.isConnected) trigger.focus({preventScroll:true});
  }
}

export function openWalletChooser(button) {
  if (dialog?.open) return;
  trigger = button?.focus ? button : document.activeElement;
  choosing = !session;
  if (session) message = '';
  discover();
  if (!dialog) createDialog();
  dialog.showModal();
  render();
  dialog.querySelector('h2').focus();
}

export function mountWalletButton(button) {
  if (!button) return;
  button.disabled = false;
  button.setAttribute('aria-haspopup','dialog');
  const label = button.querySelector('[data-wallet-label]') || button;
  const unsubscribe = subscribeWallet(current => {
    button.querySelector('.wallet-header-icon')?.remove();
    if (current) button.prepend(walletIcon(current.icon,'wallet-option-icon wallet-header-icon'));
    button.toggleAttribute('data-wallet-connected', Boolean(current));
    label.textContent = current ? current.account.slice(0,6) + '…' + current.account.slice(-4) : 'Connect wallet';
    const description = current ? 'Manage ' + current.name + ' account ' + current.account : 'Connect wallet';
    button.setAttribute('aria-label',description);
    button.title = description;
  });
  const open = () => openWalletChooser(button);
  button.addEventListener('click',open);
  return () => { unsubscribe(); button.removeEventListener('click',open); };
}
