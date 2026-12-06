// The "Try it live" section mounts the full API loop runner immediately and
// provisions a disposable sandbox lazily, on the visitor's first run — so the
// landing page and the builder guide are always exactly one click away from
// watching five real, MongoDB-backed HTTP calls succeed. When TRY_SANDBOX is off
// it falls back to running the loop against a publishable key the visitor pastes
// from their console. Either way, a key unlocks the copy-paste <script> embed.

import { useEffect, useState } from "react"
import { Link } from "react-router-dom"
import { ArrowUpRight, Code2, LoaderCircle, Sparkles } from "lucide-react"
import { APIError, api, normalizeSameOriginUrl } from "../api"
import type { ServiceCapabilities, TrySandboxResult } from "../api"
import { EmbedQuickstart } from "../console/EmbedQuickstart"
import { ApiLoopRunner } from "./ApiLoopRunner"
import { saveClaimToken } from "./claimStorage"

export function TryItLiveSection() {
  const [capabilities, setCapabilities] = useState<ServiceCapabilities | null>(null)
  const [sandbox, setSandbox] = useState<TrySandboxResult | null>(null)
  const [pastedKey, setPastedKey] = useState("")
  const [manualKey, setManualKey] = useState("")
  const [embedBusy, setEmbedBusy] = useState(false)
  const [embedError, setEmbedError] = useState("")

  useEffect(() => {
    let active = true
    api
      .getServiceManifest()
      .then((caps) => {
        if (active) setCapabilities(caps)
      })
      .catch(() => {
        if (active) setCapabilities({ trySandbox: false, builderSignup: false, operatorConfigured: false, vibeEnabled: false, vibeAIEnabled: false, oauthProviders: [], emailEnabled: false })
      })
    return () => {
      active = false
    }
  }, [])

  // Provisions a sandbox on the first run and remembers it (plus its one-time
  // claim token) so later runs and the "Keep this app" link reuse the same app.
  async function ensureSandbox() {
    if (sandbox) {
      return { pk: sandbox.publishableKey, base: normalizeSameOriginUrl(sandbox.apiBase || window.location.origin), expiresAt: sandbox.expiresAt }
    }
    try {
      const result = await api.startTrySandbox()
      saveClaimToken(result.publishableKey, result.claim.token)
      setSandbox(result)
      return { pk: result.publishableKey, base: normalizeSameOriginUrl(result.apiBase || window.location.origin), expiresAt: result.expiresAt }
    } catch (error) {
      if (error instanceof APIError && error.status === 503) {
        throw new Error("The playground is full right now. Please try again in a few minutes.")
      }
      throw new Error(error instanceof APIError ? error.message : "Could not start a sandbox right now.")
    }
  }

  async function startEmbed() {
    setEmbedBusy(true)
    setEmbedError("")
    try {
      await ensureSandbox()
    } catch (error) {
      setEmbedError(error instanceof Error ? error.message : "Could not start a sandbox right now.")
    } finally {
      setEmbedBusy(false)
    }
  }

  const keepLink = sandbox ? (
    <Link className="button primary" to={`/console?claim=${encodeURIComponent(sandbox.publishableKey)}`}>
      Keep this app <ArrowUpRight aria-hidden="true" size={16} />
    </Link>
  ) : undefined

  return (
    <section className="guide-section try-live-section" id="try-live">
      <div className="guide-section-heading">
        <p className="eyebrow">
          <Sparkles aria-hidden="true" size={15} /> Try it live
        </p>
        <h2>Register, save, publish in 60 seconds.</h2>
        <p>
          Run the whole auth-to-public API loop against a real backend, right
          here — no install, no signup. Watch ownership get enforced on every
          request, then keep the app you just tried.
        </p>
      </div>

      {capabilities?.trySandbox ? (
        <>
          <ApiLoopRunner
            mode="sandbox"
            appName="your sandbox"
            onEnsureSandbox={ensureSandbox}
            expiresAt={sandbox?.expiresAt}
            onKeep={keepLink}
          />
          {sandbox ? (
            <>
              <EmbedQuickstart
                base={normalizeSameOriginUrl(sandbox.apiBase || window.location.origin)}
                pk={sandbox.publishableKey}
                appName="My demo"
                originNote="This sandbox accepts any origin and expires soon. Keep the app to make it permanent; the same tag keeps working."
              />
              <div className="runner-keep">{keepLink}</div>
            </>
          ) : (
            <div className="try-live-embed-cta">
              <p>
                <strong>Rather paste than watch?</strong> Get a sandbox key and a one-line{" "}
                <code>&lt;script&gt;</code> tag for any HTML page.
              </p>
              <button type="button" className="button secondary" onClick={() => void startEmbed()} disabled={embedBusy}>
                {embedBusy ? <LoaderCircle aria-hidden="true" className="spin" size={15} /> : <Code2 aria-hidden="true" size={15} />} Get the script tag
              </button>
              {embedError ? <p className="form-error" role="alert">{embedError}</p> : null}
            </div>
          )}
        </>
      ) : capabilities ? (
        <div className="try-live-fallback">
          <p>
            Live try-it isn’t enabled on this deployment. Paste a publishable key
            from your <Link to="/console">console</Link> to run the same loop
            against your own app:
          </p>
          <div className="try-live-key">
            <input value={pastedKey} onChange={(event) => setPastedKey(event.target.value.trim())} placeholder="pk_…" aria-label="Publishable key" />
            <button type="button" className="button secondary" onClick={() => setManualKey(pastedKey)} disabled={!pastedKey.startsWith("pk_")}>
              Load runner
            </button>
          </div>
          {manualKey ? (
            <>
              <ApiLoopRunner base={window.location.origin} pk={manualKey} mode="app" appName="your app" />
              <EmbedQuickstart
                base={window.location.origin}
                pk={manualKey}
                appName="My demo"
                originNote="Pages must run on one of the app's allowed browser origins. Add them in the console."
              />
            </>
          ) : null}
        </div>
      ) : (
        <p className="quiet">Checking availability…</p>
      )}
    </section>
  )
}
