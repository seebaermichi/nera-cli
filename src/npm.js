import { execFileSync, spawn } from 'node:child_process'
import path from 'node:path'
import { killTree } from '@nera-static/plugin-utils/process'

// Characters cmd.exe cannot carry inside a double-quoted argument: a quote
// ends it, `%` expands a variable even inside quotes, and a line break or NUL
// ends the command line.
const CMD_UNSAFE = /["%\r\n\0]/

// The stdio of a child (npm, a plugin's template bin) whose parent's stdout
// is a protocol channel or a --json object: stdin closed, so it never waits
// for an answer, and its stdout and stderr both on fd 2. Rerouting this
// process's writes (json-output.js) does not reach a child, so 'inherit'
// would let it write straight into stdout.
export const STDIO_OFF_STDOUT = Object.freeze(['ignore', 2, 2])

// Quote one argument for cmd.exe and the C runtime that parses it again for
// node.exe (npm.cmd hands `%*` on): inside quotes `&|<>^` and spaces are
// literal; backslashes before the closing quote are doubled, or the last one
// would escape it.
function quoteForCmd(arg) {
    if (CMD_UNSAFE.test(arg)) {
        throw new Error(
            `Nera cannot pass ${JSON.stringify(arg)} to npm on Windows: ` +
                'it contains a double quote, a percent sign, a line break or a NUL.',
        )
    }
    return `"${arg.replace(/(\\+)$/, '$1$1')}"`
}

// How to start npm on `platform`. On Windows npm is a batch file, npm.cmd,
// which execFileSync neither finds without the extension nor spawns without
// a shell (Node refuses since CVE-2024-27980); under `shell: true` Node joins
// the arguments with spaces, so each one is quoted here, exactly once.
// Everywhere else npm runs directly, and no shell ever sees an argument.
export function npmCommand(args, platform = process.platform) {
    if (platform !== 'win32') return { file: 'npm', args, shell: false }
    return { file: 'npm.cmd', args: args.map(quoteForCmd), shell: true }
}

// Run npm with execFileSync's `(file, args, options)` shape and return its
// result. `options` (cwd, stdio, encoding, …) pass through unchanged; win32
// only adds `shell: true`. `platform` and `exec` are injectable for tests.
export function runNpm(
    args,
    options = {},
    { platform = process.platform, exec = execFileSync } = {},
) {
    const command = npmCommand(args, platform)
    return exec(
        command.file,
        command.args,
        command.shell ? { ...options, shell: true } : options,
    )
}

// `group` of spawnChild: how long after the child's exit it may take until its
// output is closed and its group is gone, and how often that is looked at.
const GROUP_GRACE_MS = 1000
const GROUP_POLL_MS = 10

// SIGKILL for what an exited child left behind in its process group; false
// when nothing is left. killTree leaves such a child alone, because its pid may
// have been given away. Here it cannot have been: a group's id is not reused
// while the group has a member, and the first call comes with the exit itself.
// Windows has no groups, so what outlives the child there is not found.
function killSurvivors(pid) {
    if (process.platform === 'win32') return false
    try {
        return process.kill(-pid, 'SIGKILL')
    } catch {
        return false
    }
}

// The `group` half of spawnChild. An abort kills the child's whole group. Once
// the child has exited, whatever is left of the group is killed too, and
// `ended(code, killedBy, aborted)` is called when the group is gone and the
// output closed, at the latest GROUP_GRACE_MS after the exit: a process that
// left the group can hold the output open for as long as it likes. `aborted`
// is the state at the exit, so an abort that comes later changes nothing.
// `failed(err)` is called for a child that could not be started.
function superviseGroup(child, signal, { failed, ended }) {
    const onAbort = () => killTree(child)
    const stopListening = () => signal?.removeEventListener('abort', onAbort)
    signal?.addEventListener('abort', onAbort, { once: true })

    let closed = false
    child.on('close', () => (closed = true))
    child.on('error', (err) => {
        // With a pid it did start, and only a kill failed: its exit decides.
        if (child.pid !== undefined) return
        stopListening()
        failed(err)
    })
    child.on('exit', (code, killedBy) => {
        stopListening()
        const aborted = signal?.aborted ?? false
        const deadline = performance.now() + GROUP_GRACE_MS
        let survivors = true
        const settleOnceGone = () => {
            // Never again after the group was seen gone: its id is free then.
            survivors = survivors && killSurvivors(child.pid)
            if ((survivors || !closed) && performance.now() < deadline) {
                setTimeout(settleOnceGone, GROUP_POLL_MS)
                return
            }
            child.stdout?.destroy()
            child.stderr?.destroy()
            ended(code, killedBy, aborted)
        }
        settleOnceGone()
    })
}

// Run one child without blocking the event loop: `spawn`'s own `signal` kills
// it on abort. Resolves to its stdout (a string; '' when stdout is not piped).
// A non-zero exit rejects with an error carrying `code`, `stdout` and `stderr`,
// like execFileSync's; a spawn failure (ENOENT, …) rejects with spawn's error.
// An abort, also one before the start, rejects with `signal.reason` once the
// child has exited, so nothing it writes outlives the promise. `env` defaults
// to process.env; `shell` is for npm.cmd on win32 only (see npmCommand).
// `group` (default off) is for a caller without a terminal, such as a server:
// the child gets a process group of its own on POSIX, an abort kills everything
// it started (killTree), and what it leaves behind when it exits is killed
// before the promise settles (superviseGroup). A terminal's Ctrl-C does not
// reach such a group, hence not the default.
export function spawnChild(
    file,
    args,
    { cwd, env = process.env, stdio = 'pipe', signal, shell = false, group = false } = {},
) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(signal.reason)
            return
        }
        let settled = false
        const settle = (fn, value) => {
            if (settled) return
            settled = true
            fn(value)
        }
        let child
        try {
            child = spawn(file, args, {
                cwd,
                env,
                stdio,
                shell,
                windowsHide: true,
                // `detached` makes the group; on Windows it would open a console.
                ...(group ? { detached: process.platform !== 'win32' } : { signal }),
            })
        } catch (err) {
            settle(reject, err)
            return
        }
        let stdout = ''
        let stderr = ''
        child.stdout?.setEncoding('utf-8').on('data', (chunk) => (stdout += chunk))
        child.stderr?.setEncoding('utf-8').on('data', (chunk) => (stderr += chunk))
        const ended = (code, killedBy, aborted) => {
            if (aborted) return settle(reject, signal.reason)
            if (code === 0) return settle(resolve, stdout)
            const err = new Error(
                `Command failed: ${[file, ...args].join(' ')}` +
                    `${killedBy ? ` (killed by ${killedBy})` : ` (exit code ${code})`}` +
                    `${stderr ? `\n${stderr}` : ''}`,
            )
            Object.assign(err, { code, signal: killedBy, stdout, stderr })
            settle(reject, err)
        }
        if (group) {
            superviseGroup(child, signal, { failed: (err) => settle(reject, err), ended })
            return
        }
        // On abort spawn emits an AbortError here; wait for `exit` instead,
        // which a grandchild holding the pipes open cannot delay.
        child.on('error', (err) => {
            if (!signal?.aborted) settle(reject, err)
        })
        child.on('exit', () => {
            if (signal?.aborted) settle(reject, signal.reason)
        })
        child.on('close', (code, killedBy) => ended(code, killedBy, signal?.aborted))
    })
}

// runNpm without blocking: npm through npmCommand (npm.cmd on win32) and
// spawnChild, with spawnChild's options (cwd, env, stdio, signal, group) and result.
// `platform` and `spawn` are injectable for tests.
export function runNpmAsync(
    args,
    options = {},
    { platform = process.platform, spawn: run = spawnChild } = {},
) {
    const command = npmCommand(args, platform)
    return run(
        command.file,
        command.args,
        command.shell ? { ...options, shell: true } : options,
    )
}

// The one npm setting an isolated npm takes from its caller: which registry
// to ask (a mirror, a test server). The first one that is set wins.
const REGISTRY_KEYS = ['npm_config_registry', 'NPM_CONFIG_REGISTRY']

// The PATH of an env object. Windows ignores the case of the name (`Path`),
// but a copy of process.env does not.
function pathOf(env, platform) {
    if (platform !== 'win32') return env.PATH
    return env[Object.keys(env).find((key) => key.toUpperCase() === 'PATH')]
}

// The whole environment of an npm that must see nothing of its caller, for a
// server that builds sites for others: built from scratch, with only `env`'s
// PATH and registry in it. npm's cache goes to `scratch`, and so do its user
// and global npmrc, two files that must not exist there, so npm reads neither
// ~/.npmrc nor the global one and has no token to send. (On Windows, Node
// itself adds the variables a process cannot start without.) A project .npmrc
// is found through npm's `cwd`, which is the caller's to choose.
// `platform` is injectable for tests.
export function isolatedNpmEnv(scratch, env = process.env, platform = process.platform) {
    const registry = REGISTRY_KEYS.map((key) => env[key]).find(Boolean)
    return {
        // The running node first, so npm's `#!/usr/bin/env node` finds it.
        PATH: [path.dirname(process.execPath), pathOf(env, platform)]
            .filter(Boolean)
            .join(path.delimiter),
        ...(registry ? { npm_config_registry: registry } : {}),
        npm_config_cache: path.join(scratch, 'npm-cache'),
        // Two names, because npm refuses one file for both.
        npm_config_userconfig: path.join(scratch, 'user.npmrc'),
        npm_config_globalconfig: path.join(scratch, 'global.npmrc'),
        npm_config_update_notifier: 'false',
        npm_config_loglevel: 'error',
        // One retry after half a second rides out a blip. npm's default (two,
        // 10 s to 60 s apart) keeps a caller waiting for minutes.
        npm_config_fetch_retries: '1',
        npm_config_fetch_retry_mintimeout: '500',
        npm_config_fetch_retry_maxtimeout: '500',
    }
}
