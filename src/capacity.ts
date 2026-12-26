import { availableParallelism, loadavg } from 'node:os'
import { execFileSync } from 'node:child_process'

export type Capacity = { cpus: number; load: number; pressure: number; availableMiB: number }

export const sampleCapacity = (): Capacity | undefined => {
  if (process.platform !== 'darwin') return undefined
  try {
    const options = { encoding: 'utf8', timeout: 1500 } as const
    const pressure = Number(execFileSync('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'], options))
    const stats = execFileSync('/usr/bin/vm_stat', [], options)
    const pageSize = Number(stats.match(/page size of (\d+)/)?.[1])
    const pages = Number(stats.match(/Pages free:\s+(\d+)/)?.[1]) + Number(stats.match(/Pages inactive:\s+(\d+)/)?.[1])
    const availableMiB = Math.floor(pages * pageSize / 1048576)
    const load = loadavg()[0] ?? NaN
    if (![pressure, availableMiB, load].every(Number.isFinite) || pressure < 1) return undefined
    return { cpus: availableParallelism(), load, pressure, availableMiB }
  } catch {
    return undefined
  }
}

export const capacityDelay = (sample: Capacity | undefined, boot: boolean, busy: boolean) => {
  if (!sample) return busy ? 'capacity unavailable alongside another session' : undefined
  if (sample.pressure !== 1) return 'macOS memory pressure'
  if (sample.load >= sample.cpus * 2) return 'high CPU load (' + sample.load.toFixed(1) + ')'
  const needed = boot ? 3072 : 1536
  if (sample.availableMiB < needed) return 'low memory (' + sample.availableMiB + ' MiB available, need ' + needed + ')'
  return undefined
}
