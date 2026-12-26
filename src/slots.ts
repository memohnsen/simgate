/** Slot one preserves the original Metro protocol. Extra slots are for device-aware iOS sessions. */
import { mkdirSync, readdirSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

import {
  LockHeldByWorktreeError,
  describeOwner,
  isOwnerAlive,
  isProcessAlive,
  readLockOwner,
  reclaimStaleLock,
  releaseLock,
  sweepLeftovers,
  tryAcquireLock,
  writeLockOwner,
  type AcquireLocks,
  type LockOwner,
  type SimulatorSession,
} from './lock'
import { isSimulatorUdid, type DeviceChoice, type Simulator } from './devices'

import { capacityDelay, sampleCapacity, type Capacity } from './capacity'

const POLL_INTERVAL_MS = 2_000
const REPORT_INTERVAL_MS = 30_000
/** Polls that must find the same unreadable lock before it is treated as corrupt. */
const CORRUPT_LOCK_POLLS = 3
/** Re-plans after losing a device claim race, before giving the slot back for a poll. */
const CLAIM_ATTEMPTS = 3

const stem = (basePath: string) => basePath.replace(/\.lock$/, '')

export const slotNumbers = (basePath: string) => {
  const prefix = basename(stem(basePath)) + '-'
  const slots = new Set<number>()
  try {
    for (const name of readdirSync(dirname(basePath))) {
      if (name === basename(basePath)) slots.add(1)
      if (!name.startsWith(prefix)) continue
      const n = Number(name.slice(prefix.length).match(/^([1-9]\d*)\.lock$/)?.[1])
      if (Number.isSafeInteger(n) && n > 1 && n <= 65535) slots.add(n)
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  let next = 1
  while (slots.has(next)) next++
  slots.add(next)
  return [...slots].sort((a, b) => a - b)
}

export const slotLockPath = (basePath: string, slot: number) => (slot === 1 ? basePath : `${stem(basePath)}-${slot}.lock`)

/** Each slot's Metro port: the base port (8081) for slot 1, the next one up for slot 2. */
export const slotPort = (basePort: number, slot: number) => basePort + slot - 1

export const deviceLockPath = (basePath: string, udid: string) => {
  if (!isSimulatorUdid(udid)) throw new Error(`Not a simulator UDID: ${udid}`)
  return `${stem(basePath)}-device-${udid}.lock`
}

type IsAlive = (pid: number, startedAt?: string) => boolean

/** The live owner of the lock at `path`, if any. */
const liveOwner = (path: string, isAlive: IsAlive) => {
  const owner = readLockOwner(path)
  return owner !== undefined && isOwnerAlive(owner, isAlive) ? owner : undefined
}

/** UDIDs claimed by live sessions other than the one with `token`. */
export const claimedDevices = (basePath: string, token: string, isAlive: IsAlive = isProcessAlive) => {
  const prefix = `${basename(stem(basePath))}-device-`
  const claimed = new Set<string>()
  let names: string[]
  try {
    names = readdirSync(dirname(basePath))
  } catch {
    return claimed
  }
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith('.lock')) continue
    const udid = name.slice(prefix.length, -'.lock'.length)
    if (!isSimulatorUdid(udid)) continue
    const owner = liveOwner(join(dirname(basePath), name), isAlive)
    if (owner !== undefined && owner.token !== token) claimed.add(udid)
  }
  return claimed
}

/**
 * Whether a session that could not take slot 1 may try slot 2: only an iOS session, and only
 * beside a live slot-1 holder that records its slot and device. Any other holder (an older
 * checkout, MeetCal) may be driving any simulator. Slot 1 always comes first, so a lone
 * session runs where it always has, on 8081.
 */
export const maySecondSlot = (wantsDevice: boolean, slotOneHolder: LockOwner | undefined) =>
  wantsDevice && slotOneHolder?.simulatorSession !== undefined

/** The live session this worktree runs, in any slot. */
export const worktreeSession = (basePath: string, worktree: string, isAlive: IsAlive = isProcessAlive) => {
  for (const slot of slotNumbers(basePath)) {
    const owner = liveOwner(slotLockPath(basePath, slot), isAlive)
    if (owner?.worktree === worktree) return owner
  }
  return undefined
}

/** Who holds each slot, for the waiting message. */
export const describeSlots = (basePath: string, slots: readonly number[], nowMs: number, isAlive: IsAlive = isProcessAlive) =>
  slots
    .map((slot) => liveOwner(slotLockPath(basePath, slot), isAlive))
    .filter((owner) => owner !== undefined)
    .map((owner) => describeOwner(owner, nowMs))
    .join(' and ')

const claimedReason = (devices: readonly Simulator[]) =>
  `${devices.map((device) => device.name).join(', ')} (claimed by another session)`

export type ChooseDevice = (claimedByOthers: ReadonlySet<string>) => Promise<DeviceChoice>

type SlotOptions = {
  basePath: string
  basePort: number
  /** What is waiting, for messages: `Metro`, `Simulator session`. */
  label: string
  /** Plans the simulator an iOS session claims; absent for Android, web, and machines without simctl. */
  chooseDevice?: ChooseDevice
  capacity?: () => Capacity | undefined
  settleMs?: number
  pollIntervalMs?: number
  reportIntervalMs?: number
  report?: (message: string) => void
  sleep?: (ms: number) => Promise<void>
  isAlive?: IsAlive
}

type Take = 'taken' | 'held'

/**
 * Waits for a slot (and, for an iOS session, a device) and returns the held lock paths.
 * `owner.simulatorSession` names the slot, port and device once it returns.
 */
export const simulatorSlots =
  ({
    basePath,
    basePort,
    label,
    chooseDevice,
    capacity = sampleCapacity,
    settleMs = 12_000,
    pollIntervalMs = POLL_INTERVAL_MS,
    reportIntervalMs = REPORT_INTERVAL_MS,
    report = (message) => console.error(message),
    sleep = Bun.sleep,
    isAlive = isProcessAlive,
  }: SlotOptions): AcquireLocks =>
  async (owner) => {
    mkdirSync(dirname(basePath), { recursive: true })
    for (const slot of slotNumbers(basePath)) sweepLeftovers(slotLockPath(basePath, slot))
    const admission = stem(basePath) + '-admission.lock'
    sweepLeftovers(admission)
    const unreadable = new Map<string, number>()

    /** One attempt at `path`, reclaiming it first when its owner is gone or it stays unreadable. */
    const take = (path: string): Take => {
      const attempt = tryAcquireLock(path, owner)
      if (attempt.acquired) return 'taken'
      const polls = attempt.owner === undefined ? (unreadable.get(path) ?? 0) + 1 : 0
      unreadable.set(path, polls)
      if (polls >= CORRUPT_LOCK_POLLS || (attempt.owner !== undefined && !isOwnerAlive(attempt.owner, isAlive))) {
        reclaimStaleLock(path, attempt.owner)
        unreadable.delete(path)
        return tryAcquireLock(path, owner).acquired ? 'taken' : 'held'
      }
      return 'held'
    }

    /** Claims a device for the slot just taken; the waiting reason when none is free. */
    const claimDevice = async (choose: ChooseDevice, session: SimulatorSession): Promise<string | { reason: string }> => {
      for (let attempt = 0; attempt < CLAIM_ATTEMPTS; attempt += 1) {
        const choice = await choose(claimedDevices(basePath, owner.token, isAlive))
        if (choice.kind === 'unknown') throw new Error(choice.message)
        if (choice.kind === 'claimed') return { reason: 'every matching simulator is in use: ' + claimedReason(choice.devices) }
        const path = deviceLockPath(basePath, choice.device.udid)
        sweepLeftovers(path)
        owner.simulatorSession = { ...session, udid: choice.device.udid, deviceName: choice.device.name }
        if (take(path) === 'taken') return path
        owner.simulatorSession = session
      }
      return { reason: 'every matching simulator is in use: a free simulator' }
    }

    /** Takes `slot` and, for an iOS session, a device: the held paths, a waiting reason, or undefined when the slot is busy. */
    const takeSlot = async (slot: number): Promise<string[] | { reason: string } | undefined> => {
      const slotPath = slotLockPath(basePath, slot)
      const session = { slot, port: slotPort(basePort, slot) }
      owner.simulatorSession = session
      if (take(slotPath) !== 'taken') return undefined
      // The same-worktree check before acquiring is not atomic with it: two runs started
      // together from one worktree could take a slot each. The one that sees the other yields.
      const other = slotNumbers(basePath).filter((n) => n !== slot)
        .map((n) => liveOwner(slotLockPath(basePath, n), isAlive)).find((held) => held?.worktree === owner.worktree)
      if (other !== undefined && other.worktree === owner.worktree) {
        releaseLock(slotPath, owner)
        throw new LockHeldByWorktreeError(other)
      }
      if (chooseDevice === undefined) return [slotPath]
      let claim: string | { reason: string }
      try {
        claim = await claimDevice(chooseDevice, session)
      } catch (error) {
        releaseLock(slotPath, owner)
        throw error
      }
      if (typeof claim === 'string') {
        // The slot's owner file was written before the claim; record the device in it too.
        try {
          writeLockOwner(slotPath, owner)
        } catch (error) {
          releaseLock(claim, owner)
          releaseLock(slotPath, owner)
          throw error
        }
        return [slotPath, claim]
      }
      releaseLock(slotPath, owner)
      return claim
    }

    let lastReportMs = Number.NEGATIVE_INFINITY
    for (;;) {
      const mine = worktreeSession(basePath, owner.worktree, isAlive)
      if (mine !== undefined) throw new LockHeldByWorktreeError(mine)

      // Plan before taking a slot: a session whose devices are all claimed waits without
      // holding slot 1, which Android needs. The plan is redone under the slot to claim.
      const preplan = chooseDevice === undefined ? undefined : await chooseDevice(claimedDevices(basePath, owner.token, isAlive))
      if (preplan?.kind === 'unknown') throw new Error(preplan.message)
      const slots = slotNumbers(basePath)
      let result: string[] | { reason: string } | undefined
      if (preplan?.kind === 'claimed') {
        result = { reason: 'every matching simulator is in use: ' + claimedReason(preplan.devices) }
      } else if (!preplan) {
        result = await takeSlot(1)
      } else if (take(admission) === 'taken') {
        try {
          const current = slotNumbers(basePath)
          const active = current.map((n) => slotLockPath(basePath, n)).filter((path) => liveOwner(path, isAlive))
          const delay = capacityDelay(capacity(), preplan.boot, active.length > 0)
          const settling = active.some((path) => {
            const born = statSync(path, { throwIfNoEntry: false })?.birthtimeMs
            return settleMs > 0 && born !== undefined && Date.now() - born < settleMs
          })
          if (delay || settling) {
            result = { reason: delay ?? 'a recently admitted session to settle' }
          } else {
            for (const slot of current) {
              if (slotPort(basePort, slot) > 65535) break
              result = await takeSlot(slot)
              if (result || !maySecondSlot(true, liveOwner(basePath, isAlive))) break
            }
          }
        } finally {
          releaseLock(admission, owner)
        }
      }
      if (Array.isArray(result)) return result
      const waitingFor = result?.reason
      owner.simulatorSession = undefined

      const nowMs = Date.now()
      if (nowMs - lastReportMs >= reportIntervalMs) {
        const holders = describeSlots(basePath, slots, nowMs, isAlive) || 'another checkout'
        report(
          waitingFor === undefined
            ? `Waiting for ${label} in ${holders}`
            : `Waiting for ${label}: ${waitingFor}`,
        )
        lastReportMs = nowMs
      }
      await sleep(pollIntervalMs)
    }
  }
