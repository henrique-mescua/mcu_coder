import { ReactFlowProvider } from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import { useEffect, useState } from 'react'
import { CalEditor, CalList, CalProps } from './components/calibrations'
import { Canvas } from './components/canvas'
import { ChartCanvas } from './components/chart_canvas'
import { ChartPanel } from './components/chart_panel'
import { CodeView } from './components/code_view'
import { SimPanel } from './components/sim_panel'
import { VariantsView } from './components/variants'
import { Inspector } from './components/inspector'
import { Palette } from './components/palette'
import { forgetFile, openFile, saveFile } from './fileio'
import { blockPath, diagramAt, newProject } from './model/project'
import { useEditor } from './store'
import './styles.css'

export default function App() {
  const [showTypes, setShowTypes] = useState(true)
  const view = useEditor((s) => s.view)
  const simOn = useEditor((s) => s.simOn)
  const closed = useEditor((s) => !s.fileName)
  const chart = useEditor((s) => s.chart !== null)
  if (closed)
    return (
      <div className="app closed">
        <Toolbar showTypes={showTypes} setShowTypes={setShowTypes} />
      </div>
    )
  return (
    <ReactFlowProvider>
      <div className={view === 'code' || view === 'variants' ? 'app codeonly' : 'app'}>
        <Toolbar showTypes={showTypes} setShowTypes={setShowTypes} />
        {view === 'cal' ? <CalList /> : view === 'diagram' ? <Palette /> : null}
        <main className="center">
          <Tabs />
          {view === 'cal' ? <CalEditor /> : view === 'code' ? <CodeView /> : view === 'variants' ? <VariantsView /> : <Breadcrumb />}
          {view === 'diagram' ? chart ? <ChartCanvas /> : <Canvas showTypes={showTypes} /> : null}
          <Status />
        </main>
        {view === 'cal' ? <CalProps /> : view === 'code' || view === 'variants' ? null : simOn ? <SimPanel /> : chart ? <ChartPanel /> : <Inspector />}
      </div>
    </ReactFlowProvider>
  )
}

async function doOpen() {
  const st = useEditor.getState()
  if (st.dirty && !confirm('Discard unsaved changes?')) return
  try {
    const r = await openFile()
    if (r) useEditor.getState().load(r.project, r.name)
  } catch (e) {
    st.say('Open failed: ' + (e as Error).message)
  }
}

async function doSave(saveAs: boolean) {
  const st = useEditor.getState()
  if (!st.fileName) return
  try {
    const name = await saveFile(st.project, st.fileName, saveAs)
    if (name) {
      st.markSaved(name)
      st.say('Saved ' + name)
    }
  } catch (e) {
    st.say('Save failed: ' + (e as Error).message)
  }
}

function doNew() {
  const st = useEditor.getState()
  if (st.dirty && !confirm('Discard unsaved changes?')) return
  forgetFile()
  st.load(newProject(), 'model.mcu.json')
}

function doClose() {
  const st = useEditor.getState()
  if (st.dirty && !confirm('Discard unsaved changes?')) return
  forgetFile()
  st.setSim(false)
  st.load(newProject(), '')
}

function Toolbar({ showTypes, setShowTypes }: { showTypes: boolean; setShowTypes: (v: boolean) => void }) {
  const undo = useEditor((s) => s.undo)
  const redo = useEditor((s) => s.redo)
  const canUndo = useEditor((s) => s.past.length > 0)
  const canRedo = useEditor((s) => s.future.length > 0)
  const canRoute = useEditor((s) => s.view === 'diagram' && (s.selected.length > 0 || s.wires.length > 0))
  const autoRoute = useEditor((s) => s.autoRouteSelected)
  const dirty = useEditor((s) => s.dirty)
  const fileName = useEditor((s) => s.fileName)
  const closed = !fileName
  const simOn = useEditor((s) => s.simOn)
  const setSim = useEditor((s) => s.setSim)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = (e.target as HTMLElement)?.closest('input, textarea, select')
      if (!(e.ctrlKey || e.metaKey)) return
      const k = e.key.toLowerCase()
      const st = useEditor.getState()
      if (k === 's') {
        e.preventDefault()
        doSave(e.shiftKey)
      } else if (k === 'o') {
        e.preventDefault()
        doOpen()
      } else if (typing || !st.fileName) {
        return
      } else if (k === 'z' && !e.shiftKey) {
        e.preventDefault()
        st.undo()
      } else if (k === 'y' || (k === 'z' && e.shiftKey)) {
        e.preventDefault()
        st.redo()
      } else if (st.view !== 'diagram' || st.chart) {
        return // copy and paste work on blocks: only in the Diagram tab
      } else if (k === 'c') st.copy()
      else if (k === 'v') st.paste()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => {
      if (useEditor.getState().dirty) e.preventDefault()
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [])

  return (
    <header className="toolbar">
      <div className="brand">MCU Coder</div>
      <button className="btn" onClick={doNew}>New</button>
      <button className="btn" onClick={doOpen}>Open</button>
      <button className="btn" onClick={() => doSave(false)} disabled={closed}>Save</button>
      <button className="btn" onClick={() => doSave(true)} disabled={closed}>Save as</button>
      <button className="btn" onClick={doClose} disabled={closed}>Close</button>
      <span className="sep" />
      <button className="btn" onClick={undo} disabled={closed || !canUndo} title="Ctrl+Z">Undo</button>
      <button className="btn" onClick={redo} disabled={closed || !canRedo} title="Ctrl+Y">Redo</button>
      <button className="btn" onClick={autoRoute} disabled={closed || !canRoute} title="Draw again the lines of the selected blocks and lines">Auto route</button>
      <span className="sep" />
      <button className={simOn ? 'btn simon' : 'btn'} onClick={() => setSim(!simOn)} disabled={closed} title="Simulate the model (bit-exact with the generated C)">
        {simOn ? '■ Stop simulation' : '▶ Simulate'}
      </button>
      <span className="sep" />
      <label className="check small">
        <input type="checkbox" checked={showTypes} onChange={(e) => setShowTypes(e.target.checked)} />
        <span>Show types</span>
      </label>
      <div className="file">
        {fileName}
        {dirty ? ' •' : ''}
      </div>
    </header>
  )
}

function Tabs() {
  const view = useEditor((s) => s.view)
  const setView = useEditor((s) => s.setView)
  const n = useEditor((s) => s.project.calibrations.length)
  const nv = useEditor((s) => s.project.variants.length)
  return (
    <div className="tabs">
      <button className={view === 'diagram' ? 'tab cur' : 'tab'} onClick={() => setView('diagram')}>
        Diagram
      </button>
      <button className={view === 'cal' ? 'tab cur' : 'tab'} onClick={() => setView('cal')}>
        Calibrations ({n})
      </button>
      <button className={view === 'variants' ? 'tab cur' : 'tab'} onClick={() => setView('variants')}>
        Variants ({nv})
      </button>
      <button className={view === 'code' ? 'tab cur' : 'tab'} onClick={() => setView('code')}>
        C code
      </button>
    </div>
  )
}

function Breadcrumb() {
  const project = useEditor((s) => s.project)
  const path = useEditor((s) => s.path)
  const goTo = useEditor((s) => s.goTo)
  const chartId = useEditor((s) => s.chart)
  const chart = chartId ? diagramAt(project, path)?.blocks.find((b) => b.id === chartId) : undefined
  const chain = blockPath(project, path)
  return (
    <nav className="crumbs">
      <button className={chain.length ? 'crumb' : 'crumb cur'} onClick={() => goTo(0)}>
        Root
      </button>
      {chain.map((b, i) => (
        <span key={b.id}>
          <span className="arrow">›</span>
          <button className={i === chain.length - 1 && !chart ? 'crumb cur' : 'crumb'} onClick={() => goTo(i + 1)}>
            {b.name}
          </button>
        </span>
      ))}
      {chart ? (
        <span>
          <span className="arrow">›</span>
          <button className="crumb cur">{chart.name}</button>
        </span>
      ) : null}
    </nav>
  )
}

function Status() {
  const message = useEditor((s) => s.message)
  const say = useEditor((s) => s.say)
  useEffect(() => {
    if (!message) return
    const t = setTimeout(() => say(''), 6000)
    return () => clearTimeout(t)
  }, [message, say])
  return message ? <div className="status">{message}</div> : null
}
