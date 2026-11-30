// The no-build onboarding path: copy one <script> tag, or grab a single-file
// demo page that runs the whole sign-up → private-data loop against this app.

import { useState } from "react"
import { Check, Copy, Download, ExternalLink, Zap } from "lucide-react"
import { Highlighted } from "../runner/highlight"
import { useToast } from "./toastContext"
import { demoPage, embedTag, embedUsage, moduleUsage } from "./embedSnippets"
import "./embed.css"

function useCopy() {
  const toast = useToast()
  const [copied, setCopied] = useState("")
  async function copy(label: string, value: string) {
    try {
      await navigator.clipboard.writeText(value)
      setCopied(label)
      toast.success(`${label} copied`)
      window.setTimeout(() => setCopied((current) => (current === label ? "" : current)), 1500)
    } catch {
      toast.error("Clipboard blocked by the browser")
    }
  }
  return { copied, copy }
}

// ScriptTagCopy is the one-liner, always one click from the clipboard.
export function ScriptTagCopy({ base, pk }: { base: string; pk: string }) {
  const { copied, copy } = useCopy()
  const tag = embedTag(base, pk)
  return (
    <div className="embed-tag">
      <code title={tag}>{tag}</code>
      <button
        type="button"
        className="icon-button"
        aria-label={copied ? "Script tag copied" : "Copy script tag"}
        title={copied ? "Copied" : "Copy script tag"}
        onClick={() => void copy("Script tag", tag)}
      >
        {copied ? <Check aria-hidden="true" size={15} /> : <Copy aria-hidden="true" size={15} />}
      </button>
    </div>
  )
}

export function EmbedQuickstart({
  base,
  pk,
  appName,
  originNote,
}: {
  base: string
  pk: string
  appName: string
  originNote: string
}) {
  const toast = useToast()
  const { copied, copy } = useCopy()
  const [tab, setTab] = useState<"html" | "module">("html")
  const code = tab === "html" ? embedUsage(base, pk) : moduleUsage(base, pk)

  function downloadDemo() {
    const blob = new Blob([demoPage(base, pk, appName)], { type: "text/html;charset=utf-8" })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement("a")
    anchor.href = url
    anchor.download = "m-stash-demo.html"
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
    URL.revokeObjectURL(url)
    toast.success("m-stash-demo.html downloaded")
  }

  function openInCodePen() {
    const form = document.createElement("form")
    form.method = "POST"
    form.action = "https://codepen.io/pen/define"
    form.target = "_blank"
    const input = document.createElement("input")
    input.type = "hidden"
    input.name = "data"
    input.value = JSON.stringify({ title: `${appName} · m-stash demo`, html: demoPage(base, pk, appName), editors: "100" })
    form.appendChild(input)
    document.body.appendChild(form)
    form.submit()
    form.remove()
  }

  return (
    <div className="embed-quickstart">
      <div className="embed-head">
        <p className="eyebrow">
          <Zap aria-hidden="true" size={14} /> No build step
        </p>
        <h3>One line of HTML is your backend.</h3>
        <p>
          Paste this into any page and <code>window.mStash</code> handles sign-up, login, and
          per-user data. The publishable key is safe in the browser.
        </p>
      </div>

      <ScriptTagCopy base={base} pk={pk} />

      <div className="embed-actions">
        <button type="button" className="button primary small-button" onClick={downloadDemo}>
          <Download aria-hidden="true" size={15} /> Download demo.html
        </button>
        <button type="button" className="button secondary small-button" onClick={openInCodePen}>
          <ExternalLink aria-hidden="true" size={15} /> Open in CodePen
        </button>
        <button type="button" className="button secondary small-button" onClick={() => void copy("Demo page", demoPage(base, pk, appName))}>
          {copied === "Demo page" ? <Check aria-hidden="true" size={15} /> : <Copy aria-hidden="true" size={15} />} Copy demo page
        </button>
      </div>

      <div className="embed-code">
        <div className="embed-code-head">
          <div className="embed-tabs" role="tablist">
            <button type="button" role="tab" aria-selected={tab === "html"} className={tab === "html" ? "active" : ""} onClick={() => setTab("html")}>
              Plain HTML
            </button>
            <button type="button" role="tab" aria-selected={tab === "module"} className={tab === "module" ? "active" : ""} onClick={() => setTab("module")}>
              ES module / Node
            </button>
          </div>
          <button
            type="button"
            className="icon-button"
            aria-label={tab === "html" ? "Copy HTML usage" : "Copy module usage"}
            onClick={() => void copy(tab === "html" ? "HTML usage" : "Module usage", code)}
          >
            {copied === "HTML usage" || copied === "Module usage" ? <Check aria-hidden="true" size={15} /> : <Copy aria-hidden="true" size={15} />}
          </button>
        </div>
        <pre className="embed-pre">
          <Highlighted code={code} lang="fetch" />
        </pre>
      </div>

      <p className="embed-note">{originNote}</p>
    </div>
  )
}
