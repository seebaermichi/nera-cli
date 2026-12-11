import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { walkFiles } from '@nera-static/plugin-utils/files'
import { runNpmAsync } from './npm.js'
import {
    assertNpmCanInstall,
    probeNpmVersion,
    validateProjectName,
    writeSite,
} from './scaffold.js'
import { fetchStarter as defaultFetchStarter } from './starter.js'

const LOCKFILE = 'package-lock.json'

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
    validateProjectName(projectName)
    signal?.throwIfAborted()
    if (lockfile) {
        assertNpmCanInstall(await probeNpmVersion(execNpm, { env, signal }), RETRY_SITE_FILES)
    }

    const workDir = await fs.mkdtemp(path.join(tmpdir, 'nera-site-files-'))
    try {
        const { dir, firstSteps } = await writeSite(projectName, {
            cwd: workDir,
            install: false,
            starter,
            variant,
            name,
            lang,
            log,
            env,
            signal,
            execNpm,
            // writeSite resolves a local starter against its `cwd`, which
            // here is the working folder.
            fetchStarter: (spec, fetchOptions) =>
                fetchStarter(spec, { ...fetchOptions, cwd: process.cwd() }),
        })
        if (lockfile) await writeLockfile(dir, { log, env, signal, execNpm })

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

// `npm install --package-lock-only` in the site's folder. An abort rejects
// with `signal.reason`, whatever the child's own error was; npm that ends
// without a lockfile (`package-lock=false` in the user's npm config) is an
// error, not a file set without one.
async function writeLockfile(dir, { log, env, signal, execNpm }) {
    log(`📦 Resolving dependencies for ${LOCKFILE}...`)
    try {
        await execNpm(LOCKFILE_ARGS, { cwd: dir, stdio: STDIO_PIPED, env, signal })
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
