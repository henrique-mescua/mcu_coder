import react from '@vitejs/plugin-react'
import { copyFileSync, rmSync } from 'node:fs'
import { defineConfig } from 'vite'
import { viteSingleFile } from 'vite-plugin-singlefile'

// The editor is built into one self-contained file, mcu_coder.html at the project root: it opens from disk
// (file://) in Edge/Chrome, with no server. src/index.html is only the entry point of the source code.
export default defineConfig({
  root: 'src',
  base: './',
  build: { outDir: '../dist', emptyOutDir: true },
  plugins: [
    react(),
    viteSingleFile(),
    {
      name: 'copy-to-root',
      closeBundle() {
        copyFileSync('dist/index.html', 'mcu_coder.html')
        rmSync('dist', { recursive: true, force: true }) // only an intermediate step
      },
    },
  ],
})
