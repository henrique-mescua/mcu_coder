// "C code" tab: the generated files (C and A2L) (or the errors that stop the generation), and Save to a folder.

import { useEffect, useMemo, useState } from 'react'
import { saveFiles } from '../fileio'
import { generateA2l } from '../model/a2l'
import { CGenError, generateC } from '../model/cgen'
import { compile } from '../model/compile'
import { useEditor } from '../store'

export function CodeView() {
  const project = useEditor((s) => s.project)
  const fileName = useEditor((s) => s.fileName)
  const say = useEditor((s) => s.say)
  const setMarks = useEditor((s) => s.setMarks)
  const r = useMemo(() => {
    const c = compile(project, fileName)
    if (!c.program) return { errors: c.errors, files: [], marks: c.marks }
    try {
      return { errors: [], files: [...generateC(c.program), generateA2l(c.program)], marks: c.marks }
    } catch (e) {
      if (e instanceof CGenError) return { errors: e.errors, files: [], marks: c.marks }
      throw e
    }
  }, [project, fileName])
  useEffect(() => setMarks(r.marks), [r, setMarks])
  const [cur, setCur] = useState(0)

  if (r.errors.length)
    return (
      <div className="caled">
        <h2>C code</h2>
        <div className="errbox">
          {r.errors.length} problem{r.errors.length > 1 ? 's' : ''} to fix before the C code can be generated:
          {'\n\n'}
          {r.errors.join('\n')}
        </div>
      </div>
    )

  const f = r.files[Math.min(cur, r.files.length - 1)]
  return (
    <div className="codeview">
      <div className="codebar">
        {r.files.map((x, i) => (
          <button key={x.name} className={i === cur ? 'tab cur' : 'tab'} onClick={() => setCur(i)}>
            {x.name}
          </button>
        ))}
        <span className="grow" />
        <button className="btn light" onClick={() =>
            navigator.clipboard.writeText(f.text).then(
              () => say('Copied ' + f.name),
              () => say('Copy failed: the browser did not allow it'),
            )
          }>
          Copy
        </button>
        <button
          className="btn primary"
          onClick={async () => {
            try {
              const dir = await saveFiles(r.files)
              if (dir !== null) say(dir ? `Saved ${r.files.length} files in folder ${dir}` : `Downloaded ${r.files.length} files`)
            } catch (e) {
              say('Save failed: ' + (e as Error).message)
            }
          }}
        >
          Save files…
        </button>
      </div>
      <pre className="code">{f.text}</pre>
    </div>
  )
}
