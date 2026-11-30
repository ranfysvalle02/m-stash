import { describe, expect, it } from "vitest"
import { demoPage, embedTag } from "./embedSnippets"

describe("embed snippets", () => {
  it("builds a one-line tag and a demo page that cannot be broken out of by the app name", () => {
    expect(embedTag("https://stash.example/", "pk_live")).toBe(
      '<script src="https://stash.example/mstash-embed.js" data-app-key="pk_live"></script>',
    )
    const page = demoPage("https://stash.example", "pk_live", '</title><script>alert(1)</script>')
    expect(page).toContain('<script src="https://stash.example/mstash-embed.js" data-app-key="pk_live" data-persist="session"></script>')
    expect(page).not.toContain("<script>alert(1)")
    expect(page).toContain("&#60;/title&#62;")
  })
})
