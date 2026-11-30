// The no-build onboarding path: copy one <script> tag, or grab a single-file
// demo page that runs the whole sign-up → private-data loop against this app.

import { useState } from "react"
import { Check, Copy, Download, ExternalLink, FileDown, Zap } from "lucide-react"
import { Highlighted } from "../runner/highlight"
import { useToast } from "./toastContext"
import { demoPage, embedTag, embedUsage, integrationDoc, moduleUsage, reactUsage, typescriptUsage, vueUsage } from "./embedSnippets"
import "./embed.css"

function downloadFile(filename: string, contents: string, type: string) {
  const blob = new Blob([contents], { type })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement("a")
  anchor.href = url
  anchor.download = filename
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  URL.revokeObjectURL(url)
}

function useIntegrationDownload(base: string, pk: string, appName: string) {
  const toast = useToast()
  return () => {
    downloadFile("integration.md", integrationDoc(base, pk, appName), "text/markdown;charset=utf-8")
    toast.success("integration.md downloaded — paste it into your AI assistant")
  }
}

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
// With an appName it also offers integration.md, the same setup as an LLM brief.
export function ScriptTagCopy({ base, pk, appName }: { base: string; pk: string; appName?: string }) {
  const { copied, copy } = useCopy()
  const downloadIntegration = useIntegrationDownload(base, pk, appName ?? "")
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
      {appName !== undefined && (
        <button
          type="button"
          className="button secondary small-button"
          title="Download integration.md to paste into your AI assistant"
          onClick={downloadIntegration}
        >
          <FileDown aria-hidden="true" size={15} /> integration.md
        </button>
      )}
    </div>
  )
}

type SnippetTab = "html" | "ts" | "react" | "vue" | "module"

const SNIPPET_TABS: { id: SnippetTab; label: string; copyLabel: string }[] = [
  { id: "html", label: "Plain HTML", copyLabel: "HTML usage" },
  { id: "ts", label: "TypeScript", copyLabel: "TypeScript usage" },
  { id: "react", label: "React", copyLabel: "React usage" },
  { id: "vue", label: "Vue", copyLabel: "Vue usage" },
  { id: "module", label: "ES module / Node", copyLabel: "Module usage" },
]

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
  const [tab, setTab] = useState<SnippetTab>("html")
  const activeTab = SNIPPET_TABS.find((item) => item.id === tab) ?? SNIPPET_TABS[0]
  const code =
    tab === "html"
      ? embedUsage(base, pk)
      : tab === "ts"
        ? typescriptUsage(base, pk)
        : tab === "react"
          ? reactUsage(base, pk)
          : tab === "vue"
            ? vueUsage(base, pk)
            : moduleUsage(base, pk)
  const downloadIntegration = useIntegrationDownload(base, pk, appName)

  function downloadDemo() {
    downloadFile("m-stash-demo.html", demoPage(base, pk, appName), "text/html;charset=utf-8")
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
        <button type="button" className="button secondary small-button" onClick={downloadIntegration}>
          <FileDown aria-hidden="true" size={15} /> Download integration.md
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
            {SNIPPET_TABS.map((item) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={tab === item.id}
                className={tab === item.id ? "active" : ""}
                onClick={() => setTab(item.id)}
              >
                {item.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="icon-button"
            aria-label={`Copy ${activeTab.copyLabel}`}
            onClick={() => void copy(activeTab.copyLabel, code)}
          >
            {copied === activeTab.copyLabel ? <Check aria-hidden="true" size={15} /> : <Copy aria-hidden="true" size={15} />}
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
