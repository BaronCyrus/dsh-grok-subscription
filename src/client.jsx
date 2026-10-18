import { Component, useEffect, useRef, useState } from 'react'
import { en, zh } from './locales.js'
import { CHANNEL, createRpcClient, unwrap } from './rpc-contract.js'
import { LOCALE_NS, USAGE_PAGE_URL } from './constants.js'
import { SETTINGS_STYLE } from './client-settings-style.js'
import {
  COMPOSER_QUOTA_STYLE,
  GrokComposerQuota,
  notifyQuickQuota,
} from './client-composer-quota.jsx'

/**
 * Services this client entry waits for before it applies.
 *
 * Every name must exist on every host the plugin supports: Cordis keeps the
 * whole entry pending until each one resolves, and an unmet name aborts the
 * client boot (`<id>: pending (waiting for service: <name>)`).
 *
 * `settingsScope` belonged to the 0.1.5 settings implementation and was never
 * read here — `dsh-client-ui-settings` dropped the service in 0.1.7, where
 * requiring it wedged this entry. Settings sections register through the
 * `settings.section` slot, exactly as the in-box sections do.
 */
export const inject = [
  'slots', 'locale', 'connection', 'modelDirectories', 'sessions', 'remote',
]

/** Client-side safety net so Settings never sticks on Working… forever. */
const RPC_CALL_TIMEOUT_MS = 12_000
/**
 * Sign-in answers once the device-code endpoint returns a link, which can take
 * a moment on a cold or slow network; the browser round trip itself is not awaited.
 */
const LOGIN_CALL_TIMEOUT_MS = 30_000
/** How long the panel keeps polling for the session the host is authorizing. */
const LOGIN_POLL_INTERVAL_MS = 3_000
const LOGIN_POLL_TIMEOUT_MS = 10 * 60_000

function pickCopy(locale) {
  const language = typeof locale === 'string' ? locale : locale?.language ?? locale?.lang
  const resolved = language
    ?? (typeof navigator !== 'undefined' ? navigator.language : 'zh-CN')
  return String(resolved).toLowerCase().startsWith('zh') ? zh : en
}

function sourceLabel(source, t) {
  if (source === 'live') return t('catalogSourceLive')
  if (source === 'fallback') return t('catalogSourceFallback')
  return t('catalogSourceSignedOut')
}

function formatPercent(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  const rounded = Math.round(value * 10) / 10
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)
}

async function callRpc(rpc, endpoint, payload = {}, timeoutMs = RPC_CALL_TIMEOUT_MS) {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : undefined
  let timer
  try {
    const call = rpc.call(CHANNEL, endpoint, payload, controller?.signal)
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        try { controller?.abort() } catch { /* ignore */ }
        reject(new Error(`Request timed out after ${timeoutMs}ms`))
      }, timeoutMs)
    })
    return unwrap(await Promise.race([call, timeout]))
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * Keeps one bad render from blanking the whole Settings panel. A crash inside
 * the section previously surfaced to the user as an entirely black panel, which
 * says nothing about what went wrong.
 */
class SectionBoundary extends Component {
  constructor(props) {
    super(props)
    this.state = { error: undefined }
  }

  static getDerivedStateFromError(error) {
    return { error }
  }

  render() {
    const { error } = this.state
    if (!error) return this.props.children
    const t = this.props.t
    return (
      <section className="grokSubscription">
        <style>{SETTINGS_STYLE}</style>
        <div className="gsHead"><h2>{t('title')}</h2></div>
        <div className="gsCard">
          <p className="gsStatus gsStatus--error">
            {t('renderError')}: {error instanceof Error ? error.message : String(error)}
          </p>
        </div>
      </section>
    )
  }
}

/** Slot component: same panel, but a render failure degrades to a readable card. */
export function GrokSubscriptionPanel(props) {
  return (
    <SectionBoundary t={props.t}>
      <GrokSubscriptionSection {...props} />
    </SectionBoundary>
  )
}

function Chevron() {
  return (
    <svg className="gsChevron" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function Chip({ tone = 'off', children }) {
  return <span className={`gsChip gsChip--${tone}`}><span className="gsDot" />{children}</span>
}

/**
 * The states the provider route can be in, in the panel's own words. `starting`
 * is what a freshly applied plugin reports until its deferred registration
 * lands; an unrecognized value is shown verbatim rather than mislabelled.
 */
const ADAPTER_LABELS = {
  'pi-ai': 'adapterPiAi',
  unavailable: 'adapterUnavailable',
  starting: 'adapterStarting',
}

export function DiagnosticsRows({ diagnostics, t }) {
  if (!diagnostics) return null
  const adapterKey = ADAPTER_LABELS[diagnostics.adapter]
  return (
    <div className="gsRows">
      <div className="gsRow">
        <span>{t('diagnostics')}</span>
        <span className="gsRowValue">
          {adapterKey ? t(adapterKey) : diagnostics.adapter}
        </span>
      </div>
      <div className="gsRow">
        <span>{t('imageInput')}</span>
        <span className="gsRowValue">
          {diagnostics.imageInput ? t('imageInputOn') : t('imageInputOff')}
        </span>
      </div>
    </div>
  )
}

function fillTemplate(template, values) {
  return Object.entries(values).reduce(
    (text, [key, value]) => text.replaceAll(`{${key}}`, value),
    template,
  )
}

/** A release-age wait can end tomorrow, so the date is part of the time. */
function readDateTime(ms) {
  try { return new Date(ms).toLocaleString(undefined, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) }
  catch { return new Date(ms).toISOString().slice(0, 16).replace('T', ' ') }
}

export function VersionCard({ call, t }) {
  const [info, setInfo] = useState()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(false)
  const [updating, setUpdating] = useState(false)
  const [updateFailed, setUpdateFailed] = useState(false)
  /** A version pnpm still holds back under the profile's release-age policy. */
  const [pending, setPending] = useState()
  const [updated, setUpdated] = useState()
  const [restartHint, setRestartHint] = useState(false)
  const generation = useRef(0)

  const load = force => {
    const current = ++generation.current
    setLoading(true)
    setError(false)
    void call('plugin/version', { force }).then(value => {
      if (generation.current === current) setInfo(value)
    }).catch(() => {
      if (generation.current === current) setError(true)
    }).finally(() => {
      if (generation.current === current) setLoading(false)
    })
  }

  useEffect(() => {
    load(false)
    return () => { generation.current += 1 }
  }, [])

  const update = () => {
    setUpdating(true)
    setUpdateFailed(false)
    setPending(undefined)
    void call('plugin/update').then(value => {
      if (value?.pending === true) {
        setPending(value)
        return
      }
      setUpdated(value)
      setRestartHint(false)
    }).catch(() => setUpdateFailed(true)).finally(() => setUpdating(false))
  }

  const installKind = info?.install?.kind
  const showStatus = info !== undefined && updated === undefined
  return (
    <div className="gsCard">
      <div className="gsCardHead">
        <h3>{t('versionTitle')}</h3>
        <span className="gsSpacer" />
        {updated === undefined ? (
          <button className="gsBtn" type="button" disabled={loading || updating} onClick={() => load(true)}>
            {loading ? t('versionChecking') : t('versionCheck')}
          </button>
        ) : null}
      </div>
      {loading && info === undefined ? <p className="gsStatus gsStatus--busy" role="status">{t('versionChecking')}</p> : null}
      {error ? <p className="gsStatus gsStatus--error" role="alert">{t('versionFailed')}</p> : null}
      {info !== undefined ? (
        <div className="gsRows">
          <div className="gsRow"><span>{t('versionCurrent')}</span><span className="gsRowValue">v{info.current}</span></div>
          <div className="gsRow"><span>{t('versionLatest')}</span><span className="gsRowValue">v{info.latest}</span></div>
        </div>
      ) : null}
      {showStatus ? (
        <p className="gsStatus gsStatus--ok" role="status">
          {info.updateAvailable ? fillTemplate(t('versionAvailable'), { version: info.latest }) : t('versionUpToDate')}
        </p>
      ) : null}
      {showStatus && info.updateAvailable && installKind === 'npm' ? (
        <div className="gsActions">
          <button className="gsBtn gsBtn--primary" type="button" disabled={updating} onClick={update}>
            {updating ? t('versionUpdating') : t('versionUpdate')}
          </button>
        </div>
      ) : null}
      {showStatus && installKind === 'link' ? <p className="gsHint">{t('versionLinked')}</p> : null}
      {showStatus && info.updateAvailable && installKind === 'unknown' ? <p className="gsHint">{t('versionManual')}</p> : null}
      {updateFailed ? <p className="gsStatus gsStatus--error" role="alert">{t('versionUpdateFailed')}</p> : null}
      {pending !== undefined ? (
        <p className="gsHint" role="status">{typeof pending.availableAt === 'number'
          ? fillTemplate(t('versionCoolingUntil'), { version: pending.version, time: readDateTime(pending.availableAt) })
          : fillTemplate(t('versionCooling'), { version: pending.version })}</p>
      ) : null}
      {updated !== undefined ? (
        <div role="status">
          <p className="gsStatus gsStatus--ok">{fillTemplate(t('versionUpdated'), { version: updated.version })}</p>
          <p className="gsHint">{t('versionUpdatedHint')}</p>
          {restartHint ? <p className="gsHint">{t('versionRestartHint')}</p> : null}
          <div className="gsActions">
            <button className="gsBtn" type="button" onClick={() => setRestartHint(true)}>{t('versionRestart')}</button>
            <button className="gsBtn gsBtn--primary" type="button" onClick={() => window.location.reload()}>{t('versionRefresh')}</button>
            <button className="gsBtn" type="button" onClick={() => setUpdated(undefined)}>{t('versionLater')}</button>
          </div>
        </div>
      ) : null}
    </div>
  )
}

const EXPLAINED_USAGE_CODES = new Set(['unified-billing', 'missing-percent'])

function UsagePanel({ usage, t, usageBusy, onRefresh, signedIn }) {
  const ok = usage?.status === 'ok'
  const usedNumber = ok && Number.isFinite(usage.usedPercent) ? usage.usedPercent : undefined
  const remainingNumber = ok && Number.isFinite(usage.remainingPercent) ? usage.remainingPercent : undefined
  const used = usedNumber !== undefined ? formatPercent(usedNumber) : undefined
  const remaining = remainingNumber !== undefined ? formatPercent(remainingNumber) : undefined
  const resetLabel = usage?.periodEndLocal || usage?.periodEnd
  // Show what is left when the backend reports it, otherwise fall back to used.
  // Keep the numeric value for the bar width; `gaugeValue` is the display string.
  const gaugeNumber = remainingNumber ?? (usedNumber !== undefined ? 100 - usedNumber : undefined)
  const gaugeValue = gaugeNumber !== undefined ? formatPercent(gaugeNumber) : undefined
  const gaugeLabel = remainingNumber !== undefined ? t('usageRemaining') : t('usageUsed')
  const fill = gaugeNumber === undefined ? 0 : Math.min(100, Math.max(0, gaugeNumber))
  const products = Array.isArray(usage?.productUsage) ? usage.productUsage : []

  return (
    <div className="gsCard">
      <div className="gsCardHead">
        <h3>{t('usageTitle')}</h3>
      </div>
      {ok && (used !== undefined || remaining !== undefined) ? (
        <div className="gsGauge">
          <div className="gsGaugeTop">
            {gaugeValue !== undefined ? <span className="gsGaugeValue">{gaugeValue}%</span> : null}
            <span className="gsGaugeLabel">{gaugeLabel}</span>
          </div>
          <div className="gsBar" role="img" aria-label={`${gaugeLabel} ${gaugeValue ?? 0}%`}>
            <span style={{ width: `${fill}%` }} />
          </div>
          <div className="gsGaugeMeta">
            <span>{t('usageUsed')} {used ?? '—'}%</span>
            {resetLabel ? <span>{t('usageReset')} {resetLabel}</span> : null}
            {usage.periodEnd && usage.periodEndLocal ? <code>{usage.periodEnd}</code> : null}
          </div>
          {usage.percentSource === 'omitted-zero' ? <p className="gsHint">{t('usageOmittedZero')}</p> : null}
        </div>
      ) : (
        <div className="gsEmpty">
          <p>
            {EXPLAINED_USAGE_CODES.has(usage?.code)
              ? t(usage.code === 'unified-billing' ? 'usageUnifiedBilling' : 'usageMissingPercent')
              : `${t('usageUnavailable')}${usage?.reason ? `: ${usage.reason}` : ''}`}
          </p>
          {/* The window is upstream data, not a reading: show it even when no
              percentage came back, so a reset time is never lost. */}
          {usage?.periodStartLocal || usage?.periodEndLocal ? (
            <p className="gsHint">
              {t('usageWindow')}: {usage?.periodStartLocal ?? usage?.periodStart ?? '—'}
              {' → '}
              {usage?.periodEndLocal ?? usage?.periodEnd ?? '—'}
            </p>
          ) : null}
          {EXPLAINED_USAGE_CODES.has(usage?.code) && usage?.reason
            ? <p className="gsHint"><code>{usage.reason}</code></p>
            : null}
        </div>
      )}
      {products.length > 0 ? (
        <div className="gsRows">
          {products.map((row, index) => (
            <div className="gsRow" key={`${row.name ?? 'row'}-${index}`}>
              <span>{row.name ?? '—'}</span>
              <span className="gsRowValue">
                {typeof row.usedPercent === 'number' ? `${formatPercent(row.usedPercent)}%` : '—'}
              </span>
            </div>
          ))}
        </div>
      ) : null}
      {usage?.fetchedAt ? <p className="gsHint">{t('usageFetchedAt')}: {usage.fetchedAt}</p> : null}
      {usageBusy ? <p className="gsStatus gsStatus--busy">{t('busyUsage')}</p> : null}
      <p className="gsHint">{t('usageSubtitle')}</p>
      <div className="gsActions">
        <button className="gsBtn" type="button" disabled={Boolean(usageBusy) || !signedIn} onClick={onRefresh}>
          {t('usageRefresh')}
        </button>
        <a className="gsLink" href={USAGE_PAGE_URL} target="_blank" rel="noreferrer">{t('usageOpenGrok')}</a>
      </div>
    </div>
  )
}

export function GrokSubscriptionSection({ rpc, t }) {
  const [busy, setBusy] = useState('')
  const [usageBusy, setUsageBusy] = useState(false)
  const [error, setError] = useState('')
  /** The last sign-in never reached auth.x.ai: explain the proxy setup under the error. */
  const [unreachable, setUnreachable] = useState(false)
  const [notice, setNotice] = useState('')
  const [status, setStatus] = useState(undefined)
  /** Device-code sign-in is in flight; the browser round trip owns the rest. */
  const [loginPending, setLoginPending] = useState(undefined)
  const initialUsageKick = useRef(false)

  const applyPartial = (value) => {
    if (value?.account || value?.catalog || value?.usage) {
      setStatus(current => ({ ...current, ...value }))
    }
  }

  const load = async () => {
    const value = await callRpc(rpc, 'status', {})
    setStatus(value)
    setError('')
    return value
  }

  useEffect(() => {
    void load()
      .then(value => {
        // One non-blocking usage refresh on first Settings open when signed in.
        if (initialUsageKick.current) return
        if (value?.account?.signedIn !== true) return
        initialUsageKick.current = true
        void callRpc(rpc, 'usage/refresh', {})
          .then(partial => {
            applyPartial(partial)
            notifyQuickQuota()
          })
          .catch(() => {
            // Fail soft: leave cached / Not fetched yet.
          })
      })
      .catch(item => {
        setNotice('')
        setError(item instanceof Error ? item.message : String(item))
      })
  }, [rpc])

  const kickFollowUpRefresh = () => {
    // Fire-and-forget: never set global busy (keeps Pull/login/logout buttons enabled).
    void callRpc(rpc, 'catalog/refresh', {})
      .then(partial => {
        applyPartial(partial)
      })
      .catch(() => {
        // Soft: catalog may still refresh via background/session kick.
      })
    void callRpc(rpc, 'usage/refresh', {})
      .then(partial => {
        applyPartial(partial)
        notifyQuickQuota()
      })
      .catch(() => {
        // Soft: leave cached usage / Not fetched yet.
      })
  }

  // While the device-code grant waits on the browser, poll the session instead
  // of holding one long RPC: the host answers as soon as the sign-in URL is known.
  useEffect(() => {
    if (!loginPending) return undefined
    const startedAt = Date.now()
    const timer = setInterval(() => {
      if (Date.now() - startedAt > LOGIN_POLL_TIMEOUT_MS) {
        setLoginPending(undefined)
        setError(t('loginTimeout'))
        return
      }
      void callRpc(rpc, 'status', {})
        .then(value => {
          if (value?.account || value?.catalog || value?.usage) applyPartial(value)
          if (value?.account?.signedIn !== true) return
          setLoginPending(undefined)
          setNotice(t('loginOk'))
          kickFollowUpRefresh()
        })
        .catch(() => {
          // Keep polling: a transient status failure must not abort a live login.
        })
    }, LOGIN_POLL_INTERVAL_MS)
    return () => clearInterval(timer)
  }, [loginPending, rpc])

  const run = async (endpoint) => {
    const isUsageRefresh = endpoint === 'usage/refresh'
    const isLogin = endpoint === 'login/cli' || endpoint === 'login/device'
    if (isUsageRefresh) {
      setUsageBusy(true)
    } else {
      setBusy(endpoint)
    }
    setError('')
    setUnreachable(false)
    setNotice('')
    let value
    try {
      value = await callRpc(rpc, endpoint, {}, isLogin ? LOGIN_CALL_TIMEOUT_MS : RPC_CALL_TIMEOUT_MS)
      if (value?.account || value?.catalog || value?.usage) {
        applyPartial(value)
      } else {
        await load()
      }
      if (value?.ok === false && value.error) {
        setNotice('')
        setError(value.error)
        if (isLogin && value.errorCode === 'network') setUnreachable(true)
      } else if (value?.pending === true) {
        // The device-code grant is waiting on the browser; the panel polls until the session lands.
        setLoginPending({ url: value.loginUrl, code: value.userCode })
        setNotice('')
      } else if (value?.ok !== false) {
        const successKey = {
          pull: 'pullOk',
          'login/cli': 'loginOk',
          'login/device': 'loginOk',
          logout: 'logoutOk',
          'usage/refresh': 'usageRefreshOk',
          'catalog/refresh': 'catalogRefreshOk',
        }[endpoint]
        if (successKey) setNotice(t(successKey))
        if (endpoint === 'usage/refresh' && value?.ok !== false && !value?.error) {
          notifyQuickQuota()
        }
      }
    } catch (item) {
      const message = item instanceof Error ? item.message : String(item)
      setNotice('')
      setError(message)
      // A sign-in that outlived its RPC almost always never reached auth.x.ai.
      if (isLogin && /timed out/iu.test(message)) setUnreachable(true)
    } finally {
      if (isUsageRefresh) setUsageBusy(false)
      else setBusy('')
    }

    // After successful pull/login: busy already cleared + pullOk/loginOk shown.
    // Catalog + usage refresh are fire-and-forget (do not hold Working… / disable buttons).
    const shouldFollowUp = (
      (endpoint === 'pull' || endpoint === 'login/cli' || endpoint === 'login/device')
      && value?.ok !== false
      && !value?.error
      && value?.pending !== true
    )
    if (shouldFollowUp) kickFollowUpRefresh()
  }

  const account = status?.account
  const catalog = status?.catalog
  const models = catalog?.models ?? []
  const signedIn = account?.signedIn === true

  return (
    <section className="grokSubscription">
      <style>{SETTINGS_STYLE}</style>
      <div className="gsHead">
        <h2>{t('title')}</h2>
        <Chip tone={signedIn ? 'ok' : 'off'}>{signedIn ? t('signedIn') : t('signedOut')}</Chip>
      </div>
      <p className="gsLead">{t('subtitle')}</p>

      <div className="gsCard">
        <div className="gsCardHead">
          <h3>{t('account')}</h3>
          {signedIn && account?.maskedAccount ? <span className="gsAccount">{account.maskedAccount}</span> : null}
        </div>
        <div className="gsActions">
          <button className="gsBtn gsBtn--primary" type="button" disabled={Boolean(busy) || Boolean(loginPending)} onClick={() => void run('login/cli')}>{t('loginCli')}</button>
          <button className="gsBtn" type="button" disabled={Boolean(busy)} onClick={() => void run('pull')}>{t('pull')}</button>
          <button className="gsBtn gsBtn--danger" type="button" disabled={Boolean(busy) || !signedIn} onClick={() => void run('logout')}>{t('logout')}</button>
        </div>
        {busy ? <p className="gsStatus gsStatus--busy">{t('busy')}</p> : null}
        {loginPending ? (
          <p className="gsStatus gsStatus--busy">
            {t('loginWaiting')}
            {loginPending.code ? <> · <code>{loginPending.code}</code></> : null}
            {loginPending.url
              ? <> · <a className="gsLink" href={loginPending.url} target="_blank" rel="noreferrer">{t('loginOpenBrowser')}</a></>
              : null}
          </p>
        ) : null}
        {notice ? <p className="gsStatus gsStatus--ok">{notice}</p> : null}
        {error ? <p className="gsStatus gsStatus--error">{t('error')}: {error}</p> : null}
        {error && unreachable ? <p className="gsStatus gsStatus--warn">{t('loginUnreachable')}</p> : null}
        <DiagnosticsRows diagnostics={status?.diagnostics} t={t} />
        {status?.diagnostics && !status.diagnostics.imageInput
          ? <p className="gsHint">{t('adapterHint')}</p>
          : null}
        <details className="gsDisclosure">
          <summary><Chevron />{t('loginHelp')}</summary>
          <div className="gsDisclosureBody">
            <p>{t('loginHint')}</p>
            <p>{t('deviceHint')}</p>
            <p>{t('pullHint')}</p>
          </div>
        </details>
      </div>

      <VersionCard
        t={t}
        call={(endpoint, payload) => callRpc(
          rpc,
          endpoint,
          payload,
          endpoint === 'plugin/update' ? 190_000 : RPC_CALL_TIMEOUT_MS,
        )}
      />

      <UsagePanel
        usage={status?.usage}
        t={t}
        usageBusy={usageBusy}
        signedIn={signedIn}
        onRefresh={() => void run('usage/refresh')}
      />

      <div className="gsCard">
        <div className="gsCardHead">
          <h3>{t('models')}</h3>
          <span className="gsSpacer" />
          <Chip tone={catalog?.source === 'live' ? 'ok' : catalog?.source === 'fallback' ? 'warn' : 'off'}>
            {sourceLabel(catalog?.source, t)}
          </Chip>
        </div>
        {models.length === 0 ? (
          <p className="gsEmpty">{t('noModels')}</p>
        ) : (
          <div className="gsModels">
            {models.map(model => (
              <span className="gsModel" key={model.id}>
                {model.name} <code>{model.id}</code>
              </span>
            ))}
          </div>
        )}
        {catalog?.error ? <p className="gsStatus gsStatus--error">{t('catalogError')}: {catalog.error}</p> : null}
        <div className="gsActions">
          <button className="gsBtn" type="button" disabled={!signedIn} onClick={() => void run('catalog/refresh')}>
            {t('refreshCatalog')}
          </button>
        </div>
      </div>

      <p className="gsCaveat">{t('caveats')}</p>
    </section>
  )
}

export function apply(ctx) {
  ctx.effect?.(() => ctx.locale?.register?.(LOCALE_NS, { zh, en }), 'grok-subscription: copy')

  // Prefer ctx.get('connection') (listed in inject). Soft-fail if missing so
  // apply never throws while the connection plugin is still loading.
  let connection
  try {
    connection = typeof ctx.get === 'function' ? ctx.get('connection') : undefined
  } catch {
    connection = undefined
  }
  if (!connection) connection = ctx.connection
  if (!connection?.rpc) {
    try {
      ctx.logger?.warn?.('Grok subscription Settings section skipped: connection unavailable')
    } catch {
      // ignore
    }
    return
  }

  const rpc = createRpcClient(connection.rpc)
  const bound = ctx.locale?.bind?.(LOCALE_NS)
  const t = key => {
    try {
      const value = bound?.(key)
      if (typeof value === 'string' && value && value !== key) return value
    } catch {
      // Fall through to bundled copy.
    }
    return pickCopy(ctx.locale)[key] ?? key
  }

  ctx.effect?.(() => {
    if (typeof document === 'undefined') return undefined
    const tag = document.createElement('style')
    tag.dataset.plugin = 'dsh-grok-subscription'
    tag.textContent = COMPOSER_QUOTA_STYLE
    document.head.append(tag)
    return () => tag.remove()
  }, 'grok-subscription: composer-quota-style')

  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'grok-subscription',
    order: 16,
    label: () => t('nav'),
    locale: LOCALE_NS,
    inject: () => ({ rpc, t }),
  }, GrokSubscriptionPanel))

  const installDirectorySlots = scope => {
    let modelDirectories
    try {
      modelDirectories = typeof scope.get === 'function' ? scope.get('modelDirectories') : undefined
    } catch {
      modelDirectories = undefined
    }
    if (!modelDirectories?.directoryFor) {
      try {
        ctx.logger?.warn?.('Grok composer quota skipped: modelDirectories unavailable')
      } catch {
        // ignore
      }
      return
    }
    scope.slots.inject('conversation.input.right', () => scope.slots.register({
      name: 'conversation.input.right',
      id: 'grok-subscription-quota',
      order: 16,
      locale: LOCALE_NS,
      inject: sessionId => ({
        rpc,
        t,
        directory: modelDirectories.directoryFor(sessionId).store,
      }),
    }, GrokComposerQuota))
  }

  try {
    const remoteSession = typeof ctx.get === 'function' ? ctx.get('remote.session') : undefined
    if (remoteSession === undefined) installDirectorySlots(ctx)
    else ctx.inject(['remote.session'], installDirectorySlots)
  } catch {
    installDirectorySlots(ctx)
  }
}

export { pickCopy, callRpc, RPC_CALL_TIMEOUT_MS, SectionBoundary, UsagePanel }