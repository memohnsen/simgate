import { expect, test } from 'bun:test'
import { capacityDelay } from '../src/capacity'

test('new boots need headroom and missing telemetry permits only a lone session', () => {
  const sample = { load: 3, cpus: 8, pressure: 1, availableMiB: 2048 }
  expect(capacityDelay(sample, false, true)).toBeUndefined()
  expect(capacityDelay(sample, true, false)).toContain('low memory')
  expect(capacityDelay({ ...sample, pressure: 2 }, false, false)).toContain('pressure')
  expect(capacityDelay(undefined, true, true)).toContain('unavailable')
  expect(capacityDelay(undefined, true, false)).toBeUndefined()
})
