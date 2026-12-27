import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { walkFiles } from '@nera-static/plugin-utils/files'
import { npmErrorLines } from '@nera-static/plugin-utils/process'
import { isolatedNpmEnv, runNpmAsync, spawnChild } from './npm.js'
import {
    assertNpmCanInstall,
    probeNpmVersion,
    validateProjectName,
    writeSite,
} from './scaffold.js'
import { fetchStarter as defaultFetchStarter, packStarter, starterSource } from './starter.js'

const LOCKFILE = 'package-lock.json'

// The folders in the working folder that are not the site. A project name
// cannot start with a dot, so neither is ever the site's own folder.
const NPM_SCRATCH = '.nera-npm'
const STARTER_COPY = '.nera-starter'

// Resolve the dependency tree and write only package-lock.json: nothing is
// installed, no package script runs, and npm's audit and funding requests are
// left out.
const LOCKFILE_ARGS = [
    'install',
    '--package-lock-only',
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
]

// Both streams piped, stdin closed: npm writes nothing to this process's
// stdout or stderr and cannot wait for an answer, and a failure rejects with
// what npm printed (spawnChild puts stderr into the error's message).
const STDIO_PIPED = ['ignore', 'pipe', 'pipe']

// How the npm refusal ends for a library call: there is no `nera new` to run.
const RETRY_SITE_FILES = 'call siteFiles again'

// setTimeout's limit: past it Node fires after 1 ms instead.
const MAX_TIMEOUT_MS = 2 ** 31 - 1

// How much of npm's own error a `registry_failed` message repeats.
const MAX_REASON_LINES = 3
const MAX_REASON_LENGTH = 300

// A new site as a set of files instead of a folder: createSite's code path,
// the one of `nera new`, runs in a folder of its own under the OS temp
// folder (writeSite: createSite without its closing lines, which name a
// folder to `cd` into and commands to run there), the tree is read back, and
// the folder is removed on every way out (result, error, abort). So the set
// is createSite's by construction, and a caller without a site folder (a
// hosted tool that commits through an API) gets the same site `nera new`
// writes.
//
// Returns `{ files: [{ path, content }], firstSteps }`: `path` relative to the
// site's root with `/` on every OS, `content` a Buffer, the files depth first
// with each folder's entries in byte order (walkFiles); `firstSteps` as
// createSite gives it. With `lockfile` (default true) the set also holds the
// `package-lock.json` npm resolves for the site's package.json, which
// `npm ci` in the deploy workflow needs; that is the one step that reaches
// the registry besides a starter download.
//
// `projectName` is the package name only (`.` is refused); `starter`,
// `variant`, `name` and `lang` are createSite's, a local starter path being
// relative to process.cwd(). There is no `theme`: its `latest` placeholder is
// only replaced by a real install. Every progress line goes to `log` (default
// console.log), none of them about a folder to work in; `env` reaches every
// child, and `signal` kills the running one and rejects with `signal.reason`.
//
// Three options for a server that builds sites for others, all off by default:
// - `lockfileTimeout`: how many milliseconds the lockfile step may take. Past
//   it npm is killed and the promise rejects with `code: 'registry_timeout'`;
//   npm failing there rejects with `code: 'registry_failed'`, npm's reason in
//   the message and the child's error as `cause`. With it, every child runs in
//   a process group of its own, and the timeout, `signal` and the child's own
//   exit end everything that child started (spawnChild's `group`). A starter
//   download has no timeout; `signal` bounds it.
// - `isolateNpm`: every npm call (the version check, `npm pack`, the lockfile
//   step) gets only `PATH` and the registry of `env`, reads no npmrc of the
//   caller, and runs and caches inside the working folder.
// - `copyStarter`: a local starter is copied into the working folder and read
//   from there, without its `node_modules` and symlinks.
//
// `fetchStarter` and `execNpm` are createSite's injectables; `tmpdir` (default
// os.tmpdir()) is the folder the working folder is made in. All three are for
// tests.
export async function siteFiles(projectName, options = {}) {
    const {
        starter,
        variant,
        name,
        lang,
        lockfile = true,
        lockfileTimeout,
        isolateNpm = false,
        copyStarter = false,
        log = console.log,
        env = process.env,
        signal,
        fetchStarter = defaultFetchStarter,
        execNpm = runNpmAsync,
        tmpdir = os.tmpdir(),
    } = options

    // Checked before the working folder exists; writeSite checks the rest
    // before it writes.
    if (options.theme !== undefined) {
        throw new Error(
            'siteFiles takes no theme: a theme from npm is only resolved by ' +
                '`npm install`. Use a starter, or createSite with `theme`.',
        )
    }
    if (lockfileTimeout !== undefined && !isTimeout(lockfileTimeout)) {
        throw new TypeError(
            `lockfileTimeout must be a whole number of milliseconds from 1 to ${MAX_TIMEOUT_MS}.`,
        )
    }
    validateProjectName(projectName)
    signal?.throwIfAborted()

    const workDir = await fs.mkdtemp(path.join(tmpdir, 'nera-site-files-'))
    try {
        const group = lockfileTimeout !== undefined
        const plain = group ? groupedNpm({ env, execNpm }) : { env, execNpm }
        const npm = isolateNpm
            ? await isolatedNpm(path.join(workDir, NPM_SCRATCH), { ...plain, group })
            : plain
        if (lockfile) {
            assertNpmCanInstall(
                await probeNpmVersion(npm.execNpm, { env: npm.env, signal }),
                RETRY_SITE_FILES,
            )
        }

        const { dir, firstSteps } = await writeSite(projectName, {
            cwd: workDir,
            install: false,
            starter,
            variant,
            name,
            lang,
            log,
            env: npm.env,
            signal,
            execNpm: npm.execNpm,
            // writeSite resolves a local starter against its `cwd`, which
            // here is the working folder.
            fetchStarter: async (spec, fetchOptions) => {
                const fetched = await fetchStarter(spec, {
                    ...fetchOptions,
                    cwd: process.cwd(),
                    ...(npm.pack ? { pack: npm.pack } : {}),
                })
                if (!copyStarter || starterSource(spec).kind !== 'local') return fetched
                const copy = path.join(workDir, STARTER_COPY)
                await copyStarterFolder(fetched.dir, copy)
                return { ...fetched, dir: copy }
            },
        })
        if (lockfile) await writeLockfile(dir, { log, signal, timeout: lockfileTimeout, ...npm })

        const files = []
        for (const file of walkFiles(dir, { dotfiles: true, relative: true })) {
            signal?.throwIfAborted()
            files.push({
                path: file.split(path.sep).join('/'),
                content: await fs.readFile(path.join(dir, file)),
            })
        }
        return { files, firstSteps }
    } finally {
        await fs.rm(workDir, { recursive: true, force: true })
    }
}

const isTimeout = (ms) => Number.isInteger(ms) && ms >= 1 && ms <= MAX_TIMEOUT_MS

// fetchStarter's `pack` with an npm of our own: packStarter, its `npm` calls
// through `execNpm` and its `tar` in a process group with `group`. `tmpdir` is
// packStarter's.
const packWith = ({ execNpm, group, tmpdir }) => (npmSpec, options) =>
    packStarter(npmSpec, {
        ...options,
        tmpdir,
        exec: (cmd, args, execOptions) =>
            cmd === 'npm'
                ? execNpm(args, execOptions)
                : spawnChild(cmd, args, { ...execOptions, group }),
    })

// npm for `lockfileTimeout`, as `{ env, execNpm, pack }`: every call in a
// process group of its own, a starter download included.
function groupedNpm({ env, execNpm }) {
    const groupedExec = (args, options) => execNpm(args, { ...options, group: true })
    return { env, execNpm: groupedExec, pack: packWith({ execNpm: groupedExec, group: true }) }
}

// npm for `isolateNpm`, as `{ env, execNpm, pack }`: the environment that hides
// the caller, an `execNpm` that always passes it, and fetchStarter's `pack`
// that downloads and unpacks in `scratch`. Without a `cwd` of its own a call
// runs in `scratch`, never in process.cwd(), whose .npmrc npm would read; the
// package.json there makes it npm's project. `--no-workspaces` keeps npm from
// looking further up for a workspace root around the working folder, whose
// .npmrc it would read; npm knows that switch on the command line only. `group`
// is packWith's.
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

// Copy a local starter without `node_modules` (big, and never part of a site)
// and without symlinks, which could lead a read out of the copy; sockets and
// pipes are left out too. The folder itself may be a link (npm link, pnpm), so
// it is resolved first, and is copied whatever its name.
async function copyStarterFolder(from, to) {
    const root = await fs.realpath(from)
    await fs.cp(root, to, {
        recursive: true,
        filter: async (source) => {
            if (source === root) return true
            if (path.basename(source) === 'node_modules') return false
            const stat = await fs.lstat(source)
            return stat.isDirectory() || stat.isFile()
        },
    })
}

// `npm install --package-lock-only` in the site's folder. An abort rejects
// with `signal.reason`, whatever the child's own error was; npm that ends
// without a lockfile (`package-lock=false` in the user's npm config) is an
// error, not a file set without one. With `timeout`, npm gets that many
// milliseconds, and the timeout and npm's failure are errors with a `code`.
async function writeLockfile(dir, { log, env, signal, execNpm, timeout }) {
    log(`📦 Resolving dependencies for ${LOCKFILE}...`)
    const run = (runSignal) =>
        execNpm(LOCKFILE_ARGS, { cwd: dir, stdio: STDIO_PIPED, env, signal: runSignal })
    try {
        if (timeout === undefined) await run(signal)
        else await withTimeout(run, { timeout, signal })
    } catch (err) {
        if (signal?.aborted) throw signal.reason
        throw err
    }
    try {
        await fs.access(path.join(dir, LOCKFILE))
    } catch {
        throw new Error(
            `npm wrote no ${LOCKFILE} (\`npm ${LOCKFILE_ARGS.join(' ')}\`). ` +
                'Check that `package-lock` is not switched off in the npm ' +
                'configuration, or pass `lockfile: false`.',
        )
    }
}

// `run(signal)` with a signal that aborts with the caller's, and after `timeout`
// milliseconds with a `registry_timeout` error; `run` rejects with whichever came
// first (writeLockfile lets the caller's abort win even when it came second).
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

const codedError = (code, message, options) =>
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
