import {openDetailPanel} from './detail-panel.js'
import {agentPairing, bridgeRead, pairingKey} from './order-bridge.js'

export function mountAgentPairing(trigger, chainId, isBusy) {
  const pairing = agentPairing(chainId)
  trigger.addEventListener('click', () => {
    const panel = openDetailPanel({title:'Trading agent', trigger, variant:'agent'})
    const dialog = panel.body.closest('dialog')
    const title = dialog.querySelector('h2')
    panel.body.innerHTML = `
      <div data-pairing-view>
      <p class="status agent-pairing-status" role="status"></p>
      <form class="agent-pairing-form">
        <label for="agent-pairing-code">Pairing code</label>
        <input id="agent-pairing-code" type="password" required autocomplete="off" spellcheck="false" autocapitalize="none">
        <button type="submit" class="secondary">Connect agent</button>
      </form>
      <details class="agent-pairing-help">
        <summary>Start your agent</summary>
        <p><a class="receipt-copy" href="./agent-kit.zip" download>Download the agent tools</a> and extract them. Run this command from the extracted folder, then paste the pairing code.</p>
        <code>node tools/agent_bridge.mjs</code>
      </details>
      <div class="agent-help-actions">
        <button type="button" class="secondary" data-agent-about aria-controls="agent-pairing-about">About the agent</button>
        <a class="docs-inline-link" href="#docs/agent">Read the Agent guide</a>
      </div>
      </div>
      <section class="agent-about" id="agent-pairing-about" hidden>
        <p>The agent runs on your computer. It signs and submits limit orders and runs the daily strategies you set.</p>
        <dl>
          <dt>What pairing does</dt>
          <dd>The temporary code connects this browser to your local agent. Keep it private and use the new code after restarting.</dd>
          <dt>What you authorize</dt>
          <dd>Your wallet sets which trading account the agent can use, how much it can trade and when its access expires. You control deposits and withdrawals.</dd>
          <dt>How to stop it</dt>
          <dd>Disconnect the browser to remove its pairing. To end trading authority, use Revoke agent in Account &amp; limits and confirm in your wallet.</dd>
        </dl>
        <div class="agent-help-actions">
          <button type="button" class="secondary" data-back-to-pairing>Back to pairing</button>
          <a class="docs-inline-link" href="#docs/agent">Read the full guide</a>
        </div>
      </section>`
    panel.actions.innerHTML = `
      <a class="primary" href="#trade">Open trading desk</a>
      <button type="button" class="secondary">Disconnect browser</button>`
    const status = panel.body.querySelector('[role=status]')
    const form = panel.body.querySelector('form')
    const submit = form.querySelector('button')
    const input = form.querySelector('input')
    const help = panel.body.querySelector('details')
    help.querySelector('code').textContent = 'node tools/agent_bridge.mjs --origin ' + location.origin
    const pairingView = panel.body.querySelector('[data-pairing-view]')
    const about = panel.body.querySelector('#agent-pairing-about')
    const aboutButton = pairingView.querySelector('[data-agent-about]')
    const backButton = about.querySelector('[data-back-to-pairing]')
    const openDesk = panel.actions.querySelector('a')
    const disconnect = panel.actions.querySelector('button')
    let pending = null

    function render(message, connected = false, error = false) {
      status.textContent = message
      status.dataset.error = String(error)
      form.hidden = help.hidden = connected
      panel.actions.hidden = !connected || !about.hidden
    }

    function showAbout(show) {
      pairingView.hidden = show
      about.hidden = !show
      panel.actions.hidden = show || !form.hidden
      title.textContent = show ? 'About the trading agent' : 'Trading agent'
      const button = show ? backButton : aboutButton
      button.focus()
    }

    async function check(code, entered = false) {
      if (pending) return
      if (entered && isBusy()) {
        render('Finish the current trading action before connecting an agent.', false, true)
        return
      }
      const current = pairing.code
      const request = pending = new AbortController()
      submit.disabled = true
      render('Checking your local agent…')
      try {
        const keys = pairingKey(code)
        const signal = AbortSignal.any([request.signal, AbortSignal.timeout(12000)])
        const reply = await bridgeRead('sessions', {}, keys, signal)
        if (!panel.isOpen()) return
        if (reply.chainId !== chainId || !Array.isArray(reply.sessions)) {
          throw Error('This agent is configured for a different network.')
        }
        if (entered) {
          if (isBusy() || pairing.code !== current) throw Error('The trading session changed. Please try again.')
          pairing.set(code)
        } else if (pairing.code !== code) {
          render('Agent disconnected. Enter the pairing code to reconnect.')
          return
        }
        input.value = ''
        render('Agent connected. Open the trading desk to manage account binding.', true)
        if (about.hidden) openDesk.focus()
      } catch (error) {
        if (!panel.isOpen() || request.signal.aborted) return
        if (error.status === 401 && pairing.code === code) pairing.set(null)
        render(error.name === 'TimeoutError' ? 'The local agent did not respond in time. Try again.' : error.message, false, true)
      } finally {
        pending = null
        submit.disabled = false
      }
    }

    form.addEventListener('submit', event => {
      event.preventDefault()
      void check(input.value.trim(), true)
    })
    openDesk.addEventListener('click', panel.close)
    aboutButton.addEventListener('click', () => showAbout(true))
    backButton.addEventListener('click', () => showAbout(false))
    for (const guide of panel.body.querySelectorAll('a[href="#docs/agent"]')) guide.addEventListener('click', panel.close)
    disconnect.addEventListener('click', () => {
      if (isBusy()) {
        render('Finish the current trading action before disconnecting.', true, true)
        return
      }
      pairing.set(null)
      render('Agent disconnected. Enter the pairing code to reconnect.')
      input.focus()
    })
    dialog.addEventListener('close', () => { pending?.abort(); input.value = '' }, {once:true})
    if (pairing.code) void check(pairing.code)
    else render('Enter the pairing code from your running local agent.')
  })
}
