// Open and save model files. Edge/Chrome: real files on disk (File System Access API), so Save writes the
// same file again. Other browsers: download / upload.

import { checkProject, type Project } from './model/project'

type Handle = { name: string; getFile(): Promise<File>; createWritable(): Promise<{ write(d: string): Promise<void>; close(): Promise<void> }> }

const PICK = { types: [{ description: 'MCU Coder model', accept: { 'application/json': ['.json'] } }] }
const w = window as unknown as {
  showOpenFilePicker?: (o: unknown) => Promise<Handle[]>
  showSaveFilePicker?: (o: unknown) => Promise<Handle>
  showDirectoryPicker?: (o: unknown) => Promise<{ name: string; getFileHandle(n: string, o: { create: boolean }): Promise<Handle> }>
}

/** Writes text files into a folder chosen by the user (Edge/Chrome), or downloads them one by one.
 *  Returns the folder name, '' for downloads, or null when cancelled. */
export async function saveFiles(files: { name: string; text: string }[]): Promise<string | null> {
  if (w.showDirectoryPicker) {
    let dir
    try {
      dir = await w.showDirectoryPicker({ id: 'mcu-c', mode: 'readwrite' })
    } catch {
      return null
    }
    for (const f of files) {
      const h = await dir.getFileHandle(f.name, { create: true })
      const out = await h.createWritable()
      await out.write(f.text)
      await out.close()
    }
    return dir.name
  }
  for (const f of files) download(f.name, f.text, 'text/plain')
  return ''
}

let current: Handle | null = null

export function forgetFile() {
  current = null
}

export async function openFile(): Promise<{ project: Project; name: string } | null> {
  if (w.showOpenFilePicker) {
    let hs: Handle[]
    try {
      hs = await w.showOpenFilePicker(PICK)
    } catch {
      return null // cancelled
    }
    const text = await (await hs[0].getFile()).text()
    const project = checkProject(JSON.parse(text))
    current = hs[0]
    return { project, name: hs[0].name }
  }
  const file = await new Promise<File | null>((resolve) => {
    const i = document.createElement('input')
    i.type = 'file'
    i.accept = '.json'
    i.onchange = () => resolve(i.files?.[0] ?? null)
    i.oncancel = () => resolve(null)
    i.click()
  })
  if (!file) return null
  return { project: checkProject(JSON.parse(await file.text())), name: file.name }
}

/** Returns the file name written, or null when cancelled. */
export async function saveFile(p: Project, name: string, saveAs: boolean): Promise<string | null> {
  const text = JSON.stringify(p, null, 1) + '\n'
  if (w.showSaveFilePicker) {
    if (!current || saveAs) {
      try {
        current = await w.showSaveFilePicker({ ...PICK, suggestedName: name })
      } catch {
        return null
      }
    }
    const out = await current.createWritable()
    await out.write(text)
    await out.close()
    return current.name
  }
  download(name, text, 'application/json')
  return name
}

function download(name: string, text: string, type: string) {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([text], { type }))
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 10000) // the browser reads the file after click() returns
}
