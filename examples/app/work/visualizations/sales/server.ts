import { serve } from '@anureo/app'

serve({
  async 'sales.total'({ region }, ctx) {
    if (typeof region !== 'string') throw ctx.invalidParams('region')
    const rows = await ctx.inputs.readJson('sales')
    if (!Array.isArray(rows)) throw ctx.invalidData('sales')
    let total = 0
    for (const row of rows) {
      if (typeof row?.region !== 'string' || !Number.isSafeInteger(row.amount)) throw ctx.invalidData('sales')
      if (row.region === region) total += row.amount
      if (!Number.isSafeInteger(total)) throw ctx.invalidData('sales')
    }
    return { region, total }
  },
})
