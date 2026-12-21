import { rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { RefactorReport } from './results'

/** Publish the current report as newline-terminated JSON and resolve after replacing report.json.
 * checkpointStep saves the design outcome before its failure gate, prepareModules saves the plan
 * before dispatch, and runModules saves each recorded outcome in integration order. withRun
 * awaits the last publication attempt before releasing the lock.
 * The caller supplies an existing run directory and serializes writes under the writer lock
 * because all saves use the same sibling temporary file. Serialization and filesystem errors
 * reject. A failed write or rename may leave a temporary file beside the previous snapshot. */
export async function saveReport(report: RefactorReport): Promise<void> {
  const path = join(report.directory, 'report.json')
  const temporary = `${path}.tmp`
  const contents = `${JSON.stringify(report, null, 2)}\n`
  await writeFile(temporary, contents).catch((cause: NodeJS.ErrnoException) => {
    if (cause.path) throw cause
    throw Object.assign(new Error(`Could not write ${temporary}: ${cause.message}`, { cause }), {
      code: cause.code,
      path: temporary,
    })
  })
  await rename(temporary, path)
}
