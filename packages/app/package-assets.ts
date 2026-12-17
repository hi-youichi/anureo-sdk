import { copyFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'

await copyFile('../../LICENSE', 'dist/LICENSE')
for (const file of ['data/public/sales.json', 'work/visualizations/sales/index.html', 'work/visualizations/sales/app.json', 'work/visualizations/sales/server.ts']) {
  const destination = join('dist/example', file)
  await mkdir(dirname(destination), { recursive: true })
  await copyFile(join('../../examples/app', file), destination)
}
