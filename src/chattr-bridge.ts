/**
 * chattr WebView2 bridge — lets the chattr desktop app drive PPTist as its
 * bundled .pptx editor, over the same {cmd}/{type} message protocol as the
 * app's other office editors (editor.html / superdoc_editor.html /
 * pdf_annotator.html):
 *
 *   Dart → JS:  {cmd:'loadPptx', name, b64} | {cmd:'save'}
 *   JS → Dart:  {type:'ready'} | {type:'pptx-ready'} | {type:'dirty'}
 *               | {type:'saved', name, b64} | {type:'error', message}
 *
 * Installed from App.vue setup (the import/export hooks need an active
 * component/pinia context). Exports are captured at the download-anchor
 * level — PPTist's exportPPTX ends in pptxgenjs writeFile(), which clicks a
 * blob <a download>; we intercept that click and hand the bytes to Dart
 * instead of triggering a browser download.
 */
import type { Ref } from 'vue'
import { useSlidesStore } from '@/store'
import type { Slide } from '@/types/slides'

// PPTist's AI features (AIPPT, AI writing) call the upstream cloud at
// server.pptist.cn — dead weight in the offline bundled build, so the UI
// entries are hidden. Flip to re-enable if chattr ever proxies them.
export const CLOUD_AI_ENABLED = false

interface BridgeDeps {
  importPPTXFile: (files: File[], options?: { cover?: boolean }) => void
  importing: Ref<boolean>
  exportPPTX: (slides: Slide[], masterOverwrite: boolean, ignoreMedia: boolean) => void
  exporting: Ref<boolean>
}

declare global {
  interface Window {
    chrome?: { webview?: {
      postMessage: (msg: unknown) => void
      addEventListener: (type: 'message', cb: (e: { data: unknown }) => void) => void
    } }
    __pptistBridge?: ReturnType<typeof makeBridge>
    __pptistTestSink?: (msg: unknown) => void
  }
}

function post(msg: Record<string, unknown>) {
  try { window.chrome?.webview?.postMessage(msg) } catch { /* not in WebView2 */ }
  try { window.__pptistTestSink?.(msg) } catch { /* no test sink */ }
}

function b64ToFile(b64: string, name: string): File {
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return new File([bytes], name, {
    type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  })
}

function makeBridge(deps: BridgeDeps) {
  const slidesStore = useSlidesStore()
  let docName = 'presentation.pptx'
  let armed = false // suppress the import-time store churn from marking dirty

  // Any slide mutation after the document settles = dirty.
  slidesStore.$subscribe(() => { if (armed) post({ type: 'dirty' }) })

  const loadPptx = (name: string, b64: string) => {
    docName = name || 'presentation.pptx'
    armed = false
    try {
      deps.importPPTXFile([b64ToFile(b64, docName)], { cover: true })
    } catch (e) {
      post({ type: 'error', message: `Import failed to start: ${(e as Error).message}` })
      return
    }
    // importPPTXFile is fire-and-forget; watch its busy ref to completion.
    const t0 = Date.now()
    const timer = setInterval(() => {
      if (!deps.importing.value) {
        clearInterval(timer)
        setTimeout(() => { armed = true }, 500)
        post({ type: 'pptx-ready', name: docName, slides: slidesStore.slides.length })
      }
      else if (Date.now() - t0 > 120000) {
        clearInterval(timer)
        post({ type: 'error', message: 'Import timed out.' })
      }
    }, 150)
  }

  const save = () => {
    const captured = new Promise<string>((resolve, reject) => {
      const orig = HTMLAnchorElement.prototype.click
      const timeout = setTimeout(() => {
        HTMLAnchorElement.prototype.click = orig
        reject(new Error('export produced no file'))
      }, 60000)
      HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
        if (this.download && this.href.startsWith('blob:')) {
          clearTimeout(timeout)
          HTMLAnchorElement.prototype.click = orig
          resolve(this.href)
          return
        }
        return orig.call(this)
      }
    })
    try {
      deps.exportPPTX(slidesStore.slides, true, false)
    } catch (e) {
      post({ type: 'error', message: `Export failed to start: ${(e as Error).message}` })
      return
    }
    captured
      .then(blobUrl => fetch(blobUrl))
      .then(r => r.arrayBuffer())
      .then(buf => {
        const bytes = new Uint8Array(buf)
        let s = ''
        for (let i = 0; i < bytes.length; i += 0x8000) {
          s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000) as unknown as number[])
        }
        post({ type: 'saved', name: docName, b64: btoa(s) })
      })
      .catch(e => post({ type: 'error', message: `Export failed: ${(e as Error).message}` }))
  }

  const onCommand = (m: { cmd?: string, name?: string, b64?: string }) => {
    if (!m || !m.cmd) return
    if (m.cmd === 'loadPptx' && m.b64 !== undefined) loadPptx(m.name || '', m.b64)
    else if (m.cmd === 'save') save()
  }

  return { loadPptx, save, onCommand, slideCount: () => slidesStore.slides.length }
}

export function installChattrBridge(deps: BridgeDeps) {
  const bridge = makeBridge(deps)
  window.__pptistBridge = bridge
  try {
    window.chrome?.webview?.addEventListener('message', e => {
      let m = e.data
      if (typeof m === 'string') { try { m = JSON.parse(m) } catch { return } }
      bridge.onCommand(m as { cmd?: string })
    })
  } catch { /* plain browser */ }

  // Right-click on highlighted text → hand the selection to the host app's
  // Cortex/Note/To-agent menu. Capture-phase so it beats PPTist's own
  // element context menus, but ONLY when text is selected — element
  // right-clicks (no selection) keep PPTist's menus.
  document.addEventListener('contextmenu', e => {
    const sel = String(window.getSelection?.() ?? '').trim()
    if (!sel) return
    e.preventDefault()
    e.stopPropagation()
    post({ type: 'selection', text: sel, x: e.clientX, y: e.clientY })
  }, true)

  post({ type: 'ready' })
}
