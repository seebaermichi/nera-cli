import fs from 'node:fs/promises'
import path from 'node:path'
import { npmErrorLines } from '@nera-static/plugin-utils/process'
import { isolatedNpmEnv, spawnChild } from './npm.js'
import { packStarter } from './starter.js'

// npm for siteFiles and pluginFiles, which resolve a lockfile in a temp folder
// and may run on a server that does it for others: their `lockfileTimeout` and
// `isolateNpm` options are one implementation.

// npm's own folder below the caller's working folder. A project name cannot
// start with a dot, so it is never siteFiles' site.
const NPM_SCRATCH = '.nera-npm'

// Resolve the dependency tree and write only package-lock.json: nothing is
// installed, no package script runs, and npm's audit and funding requests are
// left out.
export const LOCKFILE_FLAGS = Object.freeze([
    '--package-lock-only',
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
])

// Both streams piped, stdin closed: npm writes nothing to this process's
// stdout or stderr and cannot wait for an answer, and a failure rejects with
// what npm printed (spawnChild puts stderr into the error's message).
const STDIO_PIPED = ['ignore', 'pipe', 'pipe']

// setTimeout's limit: past it Node fires after 1 ms instead.
const MAX_TIMEOUT_MS = 2 ** 31 - 1

// How much of npm's own error a `registry_failed` message repeats.
const MAX_REASON_LINES = 3
const MAX_REASON_LENGTH = 300

const isTimeout = (ms) => Number.isInteger(ms) && ms >= 1 && ms <= MAX_TIMEOUT_MS

// Refuse a `lockfileTimeout` no timer can keep; undefined means none.
export function assertLockfileTimeout(timeout) {
    if (timeout === undefined || isTimeout(timeout)) return
    throw new TypeError(
        `lockfileTimeout must be a whole number of milliseconds from 1 to ${MAX_TIMEOUT_MS}.`,
    )
}

// How a call runs npm, as `{ env, execNpm }`: the caller's own two, unless
// `group` (groupedNpm) or `isolate` (isolatedNpm, whose folder is made below
// `workDir`) is on. Both also give a `pack` for the download.
export async function serverNpm(workDir, { env, execNpm, group, isolate }) {
    const npm = group ? groupedNpm({ env, execNpm }) : { env, execNpm }
    return isolate ? isolatedNpm(path.join(workDir, NPM_SCRATCH), { ...npm, group }) : npm
}

// packStarter with an npm of our own, which is also what fetchStarter takes as
// `pack`: its `npm` calls go through `execNpm`, and its `tar` runs in a process
// group with `group`. `tmpdir` replaces the caller's own.
export const packWith = ({ execNpm, group, tmpdir }) => (npmSpec, options) =>
    packStarter(npmSpec, {
        ...options,
        tmpdir: tmpdir ?? options.tmpdir,
        exec: (cmd, args, execOptions) =>
            cmd === 'npm'
                ? execNpm(args, execOptions)
                : spawnChild(cmd, args, { ...execOptions, group }),
    })

// npm for `lockfileTimeout`, as `{ env, execNpm, pack }`: every call in a
// process group of its own, the download included.
function groupedNpm({ env, execNpm }) {
    const groupedExec = (args, options) => execNpm(args, { ...options, group: true })
    return { env, execNpm: groupedExec, pack: packWith({ execNpm: groupedExec, group: true }) }
}

// npm for `isolateNpm`, as `{ env, execNpm, pack }`: the environment that hides
// the caller, an `execNpm` that always passes it, and a `pack` that downloads
// and unpacks in `scratch`. Without a `cwd` of its own a call runs in `scratch`,
// never in process.cwd(), whose .npmrc npm would read; the package.json there
// makes it npm's project. `--no-workspaces` keeps npm from looking further up
// for a workspace root around the working folder, whose .npmrc it would read;
// npm knows that switch on the command line only. `group` is packWith's.
async function isolatedNpm(scratch, { env, execNpm, group }) {
    await fs.mkdir(scratch)
    await fs.writeFile(path.join(scratch, 'package.json'), '{}\n')
    const npmEnv = isolatedNpmEnv(scratch, env)
    const isolatedExec = ([command, ...args], options) =>
        execNpm([command, '--no-workspaces', ...args], { cwd: scratch, ...options, env: npmEnv })
    return {
        env: npmEnv,
        execNpm: isolatedExec,
        pack: packWith({ execNpm: isolatedExec, group, tmpdir: scratch }),
    }
}

// The npm run that writes the lockfile in `cwd`: `args` with LOCKFILE_FLAGS in
// them. An abort rejects with `signal.reason`, whatever the child's own error
// was. With `timeout`, npm gets that many milliseconds, and the timeout and
// npm's failure are errors with a `code` (withTimeout).
export async function runLockfileStep(args, { cwd, env, signal, execNpm, timeout }) {
    const run = (runSignal) => execNpm(args, { cwd, stdio: STDIO_PIPED, env, signal: runSignal })
    try {
        if (timeout === undefined) await run(signal)
        else await withTimeout(run, { timeout, signal })
    } catch (err) {
        if (signal?.aborted) throw signal.reason
        throw err
    }
}

// `run(signal)` with a signal that aborts with the caller's, and after `timeout`
// milliseconds with a `registry_timeout` error; `run` rejects with whichever came
// first (runLockfileStep lets the caller's abort win even when it came second).
// npm that failed by itself becomes `registry_failed`. The timer and the listener
// on the caller's signal are gone when this settles (AbortSignal.any would leave
// its own on a signal that a server may keep for long).
async function withTimeout(run, { timeout, signal }) {
    const controller = new AbortController()
    const forward = () => controller.abort(signal.reason)
    if (signal?.aborted) forward()
    signal?.addEventListener('abort', forward, { once: true })
    const timer = setTimeout(() => {
        controller.abort(
            codedError(
                'registry_timeout',
                `The npm registry did not answer within ${timeout / 1000} s.`,
            ),
        )
    }, timeout)
    try {
        await run(controller.signal)
    } catch (err) {
        const stopped = controller.signal.aborted && err === controller.signal.reason
        throw stopped ? err : registryFailure(err)
    } finally {
        clearTimeout(timer)
        signal?.removeEventListener('abort', forward)
    }
}

// An error with a `code` for callers to branch on; `options` are Error's.
export const codedError = (code, message, options) =>
    Object.assign(new Error(message, options), { code })

// What spawnChild rejects with for the lockfile step, as a `registry_failed`
// error. An npm that never ran (ENOENT) has neither an exit code nor a signal
// that killed it, and keeps its own error: the registry is not to blame.
function registryFailure(err) {
    const { code, signal: killedBy, stderr } = err ?? {}
    if (typeof code !== 'number' && !killedBy) return err
    const reason =
        npmErrorLines(stderr).slice(0, MAX_REASON_LINES).join(' ') ||
        (killedBy ? `npm was killed by ${killedBy}.` : `npm exited with code ${code}.`)
    return codedError(
        'registry_failed',
        `npm could not lock the site's dependencies: ${reason.slice(0, MAX_REASON_LENGTH)}`,
        { cause: err },
    )
}
