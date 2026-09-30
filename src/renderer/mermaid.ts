import mermaid from 'mermaid'
import { themeValue } from './dom.ts'

let initialized = false

function initialize(): void {
  const variables = Object.entries({
    background: '--bg',
    primaryColor: '--bg-elevated',
    primaryTextColor: '--fg',
    primaryBorderColor: '--fg-muted',
    secondaryColor: '--surface',
    tertiaryColor: '--bg-sidebar',
    lineColor: '--fg-muted',
    textColor: '--fg',
    fontFamily: '--font-ui',
  }).flatMap(([key, token]) => {
    const value = themeValue(token)
    return value === undefined ? [] : [[key, value]]
  })
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    // HTML labels are drawn in `<foreignObject>`, which the preview's rewrite removes.
    htmlLabels: false,
    // An error diagram is drawn into the app's own body and, without this, left there.
    suppressErrorRendering: true,
    // Layout is synchronous in the app's window, so a hostile README could freeze it with a huge graph.
    maxTextSize: 20_000,
    maxEdges: 200,
    // Mermaid adds these to its own list; none of them may be changed by a document's `%%{init}%%`.
    secure: ['htmlLabels', 'suppressErrorRendering'],
    theme: 'base',
    themeVariables: { darkMode: true, ...Object.fromEntries(variables) },
  })
  initialized = true
}

/**
 * The diagram as SVG markup, or `null` when Mermaid cannot parse it. The markup is still untrusted. The id is random
 * because the diagram's CSS is scoped to it, and a document could otherwise write that id on its own HTML.
 */
export async function renderDiagram(source: string): Promise<string | null> {
  try {
    // Inside the `try`: the theme's colours go through Mermaid's colour parser, which throws on a format it lacks.
    if (!initialized) initialize()
    return (await mermaid.render(`stewardx-mermaid-${crypto.randomUUID()}`, source)).svg
  } catch {
    return null
  }
}
