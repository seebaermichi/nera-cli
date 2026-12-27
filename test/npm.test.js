import { describe, it, expect, vi } from 'vitest'
import path from 'node:path'
import fs from 'node:fs/promises'
import fssync from 'node:fs'
import os from 'node:os'
import { npmCommand, runNpm, runNpmAsync, spawnChild } from '../src/npm.js'
import { isolatedNpmEnv } from '../src/npm.js'
import { getEventListeners } from 'node:events'
import { afterEach, beforeEach } from 'vitest'

describe('npmCommand', () => {
    it('leaves npm and its arguments untouched on posix, without a shell', () => {
        const args = ['install', '@nera-static/theme-blog@^1.0.0', '--save']
        for (const platform of ['linux', 'darwin']) {
            expect(npmCommand(args, platform)).toEqual({ file: 'npm', args, shell: false })
        }
    })

    it('runs npm.cmd through cmd.exe on win32, every argument quoted once', () => {
        expect(
            npmCommand(['install', 'a&b', 'C:\\Temp dir\\x.tgz', ''], 'win32'),
        ).toEqual({
            file: 'npm.cmd',
            args: ['"install"', '"a&b"', '"C:\\Temp dir\\x.tgz"', '""'],
            shell: true,
        })
    })

    it('doubles trailing backslashes on win32, so the closing quote stays a quote', () => {
        expect(npmCommand(['C:\\out\\'], 'win32').args).toEqual(['"C:\\out\\\\"'])
    })

    it.each([
        ['a double quote', 'a"b'],
        ['a percent sign', '%PATH%'],
        ['a newline', 'a\nb'],
        ['a carriage return', 'a\rb'],
        ['a NUL', 'a\0b'],
    ])('refuses an argument with %s on win32', (_, arg) => {
        expect(() => npmCommand(['install', arg], 'win32')).toThrow(
            /cannot pass .* to npm on Windows/,
        )
    })

    it('passes those characters on posix, where no shell reads them', () => {
        expect(npmCommand(['a"b', '%PATH%'], 'linux').args).toEqual(['a"b', '%PATH%'])
    })
})

describe('runNpm', () => {
    it('hands posix calls to exec with the options object unchanged', () => {
        const exec = vi.fn(() => 'ok')
        const options = { cwd: '/site', stdio: 'inherit', encoding: 'utf-8' }
        expect(runNpm(['install'], options, { platform: 'linux', exec })).toBe('ok')
        expect(exec).toHaveBeenCalledWith('npm', ['install'], options)
        expect(exec.mock.calls[0][2]).toBe(options)
    })

    it('adds shell: true on win32 and keeps every other option', () => {
        const exec = vi.fn()
        const options = { cwd: 'C:\\site', stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf-8' }
        runNpm(['--version'], options, { platform: 'win32', exec })
        expect(exec).toHaveBeenCalledWith('npm.cmd', ['"--version"'], {
            ...options,
            shell: true,
        })
        expect(options).not.toHaveProperty('shell')
    })

    it('throws before exec on an argument cmd.exe cannot carry', () => {
        const exec = vi.fn()
        expect(() => runNpm(['%x%'], {}, { platform: 'win32', exec })).toThrow()
        expect(exec).not.toHaveBeenCalled()
    })

    it('really runs npm, in a folder whose name has a space and an ampersand', async () => {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nera npm & '))
        try {
            const out = runNpm(['--version'], {
                cwd: dir,
                encoding: 'utf-8',
                stdio: ['ignore', 'pipe', 'pipe'],
            })
            expect(String(out).trim()).toMatch(/^\d+\.\d+\.\d+/)
        } finally {
            await fs.rm(dir, { recursive: true, force: true })
        }
    }, 30000)
})

// Real children: node itself (process.execPath), so no npm or shell is needed.
const node = (code) => [process.execPath, ['-e', code]]

const waitFor = async (check, ms = 10000) => {
    const end = Date.now() + ms
    while (!check()) {
        if (Date.now() > end) throw new Error('timed out waiting')
        await new Promise((r) => setTimeout(r, 20))
    }
}

describe('spawnChild', () => {
    it('resolves to the child\'s stdout', async () => {
        await expect(spawnChild(...node('process.stdout.write("hello")'))).resolves.toBe('hello')
    })

    it('rejects a non-zero exit with its code, stdout and stderr', async () => {
        const err = await spawnChild(
            ...node('process.stdout.write("out"); process.stderr.write("npm error boom"); process.exit(3)'),
        ).catch((e) => e)
        expect(err).toBeInstanceOf(Error)
        expect(err).toMatchObject({ code: 3, stdout: 'out', stderr: 'npm error boom' })
        expect(err.message).toMatch(/\(exit code 3\)\nnpm error boom$/)
    })

    it('rejects once with spawn\'s error when the command does not exist', async () => {
        await expect(spawnChild('nera-no-such-command-xyz', [])).rejects.toMatchObject({
            code: 'ENOENT',
        })
    })

    it('hands env and cwd to the child', async () => {
        const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'nera-spawn-')))
        try {
            const out = await spawnChild(
                ...node('process.stdout.write(process.env.NERA_SPAWN_TEST + " " + process.cwd())'),
                { cwd: dir, env: { ...process.env, NERA_SPAWN_TEST: 'seen' } },
            )
            expect(out).toBe(`seen ${dir}`)
        } finally {
            await fs.rm(dir, { recursive: true, force: true })
        }
    })

    it('settles with stdio: inherit, resolving to an empty string', async () => {
        await expect(spawnChild(...node(''), { stdio: 'inherit' })).resolves.toBe('')
    })

    it('kills a running child on abort and rejects with the abort reason once it is gone', async () => {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nera-spawn-'))
        const pidFile = path.join(dir, 'pid')
        try {
            const controller = new AbortController()
            const running = spawnChild(
                ...node(
                    `require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); ` +
                        'setInterval(() => {}, 1000)',
                ),
                { signal: controller.signal },
            )
            await waitFor(() => fssync.existsSync(pidFile) && fssync.readFileSync(pidFile, 'utf-8'))
            const pid = Number(fssync.readFileSync(pidFile, 'utf-8'))
            const reason = new Error('stop')
            controller.abort(reason)
            await expect(running).rejects.toBe(reason)
            expect(() => process.kill(pid, 0)).toThrow(/ESRCH/)
        } finally {
            await fs.rm(dir, { recursive: true, force: true })
        }
    }, 15000)

    it('never starts the child when the signal is already aborted', async () => {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nera-spawn-'))
        const marker = path.join(dir, 'ran')
        try {
            const signal = AbortSignal.abort()
            const err = await spawnChild(
                ...node(`require("fs").writeFileSync(${JSON.stringify(marker)}, "")`),
                { signal },
            ).catch((e) => e)
            expect(err).toBe(signal.reason)
            expect(err.name).toBe('AbortError')
            expect(fssync.existsSync(marker)).toBe(false)
        } finally {
            await fs.rm(dir, { recursive: true, force: true })
        }
    })
})

describe('runNpmAsync', () => {
    it('hands posix calls to spawn with the options object unchanged', async () => {
        const spawn = vi.fn(async () => 'ok')
        const options = { cwd: '/site', env: { PATH: '/shim' }, stdio: 'inherit' }
        await expect(runNpmAsync(['install'], options, { platform: 'linux', spawn })).resolves.toBe('ok')
        expect(spawn).toHaveBeenCalledWith('npm', ['install'], options)
        expect(spawn.mock.calls[0][2]).toBe(options)
    })

    it('adds shell: true on win32 and keeps every other option', async () => {
        const spawn = vi.fn(async () => '')
        const signal = new AbortController().signal
        const options = { cwd: 'C:\\site', env: { Path: 'C:\\shim' }, signal }
        await runNpmAsync(['--version'], options, { platform: 'win32', spawn })
        expect(spawn).toHaveBeenCalledWith('npm.cmd', ['"--version"'], { ...options, shell: true })
        expect(options).not.toHaveProperty('shell')
    })

    it('throws before spawning on an argument cmd.exe cannot carry', () => {
        const spawn = vi.fn()
        expect(() => runNpmAsync(['%x%'], {}, { platform: 'win32', spawn })).toThrow()
        expect(spawn).not.toHaveBeenCalled()
    })

    it('really runs npm with the given env', async () => {
        const out = await runNpmAsync(['--version'], { env: { ...process.env } })
        expect(out.trim()).toMatch(/^\d+\.\d+\.\d+/)
    }, 30000)
})

describe('isolatedNpmEnv', () => {
    const nodeDir = path.dirname(process.execPath)
    const scratch = path.join(path.sep, 'work', 'npm')
    const own = {
        npm_config_cache: path.join(scratch, 'npm-cache'),
        npm_config_userconfig: path.join(scratch, 'user.npmrc'),
        npm_config_globalconfig: path.join(scratch, 'global.npmrc'),
        npm_config_update_notifier: 'false',
        npm_config_loglevel: 'error',
        npm_config_fetch_retries: '1',
        npm_config_fetch_retry_mintimeout: '500',
        npm_config_fetch_retry_maxtimeout: '500',
    }

    it('takes PATH and the registry from the caller, and nothing else', () => {
        const env = {
            PATH: '/shim',
            HOME: '/home/me',
            NPM_TOKEN: 'secret',
            NODE_OPTIONS: '--require=/evil.js',
            HTTPS_PROXY: 'http://user:secret@proxy',
            npm_config_registry: 'http://mirror/',
            'npm_config_//mirror/:_authToken': 'secret',
            NPM_CONFIG_USERCONFIG: '/home/me/.npmrc',
            NPM_CONFIG_CACHE: '/home/me/.npm',
            npm_config__auth: 'secret',
        }
        expect(isolatedNpmEnv(scratch, env, 'linux')).toEqual({
            PATH: `${nodeDir}${path.delimiter}/shim`,
            npm_config_registry: 'http://mirror/',
            ...own,
        })
    })

    it('knows the upper-case registry variable, and passes none when none is set', () => {
        expect(isolatedNpmEnv(scratch, { NPM_CONFIG_REGISTRY: 'http://mirror/' }, 'linux')).toEqual({
            PATH: nodeDir,
            npm_config_registry: 'http://mirror/',
            ...own,
        })
        expect(isolatedNpmEnv(scratch, { npm_config_registry: '' }, 'linux')).toEqual({ PATH: nodeDir, ...own })
    })

    it('finds PATH in any case on win32 only', () => {
        const env = { Path: 'C:\\shim' }
        expect(isolatedNpmEnv(scratch, env, 'win32').PATH).toBe(`${nodeDir}${path.delimiter}C:\\shim`)
        expect(isolatedNpmEnv(scratch, env, 'linux').PATH).toBe(nodeDir)
    })
})

describe('spawnChild with group', () => {
    let dir, pids

    beforeEach(async () => {
        dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nera-group-'))
        pids = []
    })

    afterEach(async () => {
        for (const pid of pids) if (isRunning(pid)) process.kill(pid, 'SIGKILL')
        await fs.rm(dir, { recursive: true, force: true })
    })

    const isRunning = (pid) => {
        try {
            return process.kill(pid, 0)
        } catch {
            return false
        }
    }

    // A node child that starts a grandchild which never ends by itself, writes
    // the grandchild's pid to a file, and then runs `then`.
    const withGrandchild = (then, { stdio = 'inherit', detached = false } = {}) => {
        const pidFile = path.join(dir, 'pid')
        return {
            command: node(`
                const { spawn } = require("node:child_process")
                const options = ${JSON.stringify({ stdio, detached })}
                const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], options)
                require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, child.pid + "\\n")
                ${then}`),
            grandchild: async () => {
                await waitFor(() => fssync.existsSync(pidFile) && fssync.readFileSync(pidFile, 'utf-8').endsWith('\n'))
                const pid = Number(fssync.readFileSync(pidFile, 'utf-8'))
                pids.push(pid)
                return pid
            },
        }
    }

    it('answers like the default: stdout, a non-zero exit, a missing command', async () => {
        const group = true
        await expect(spawnChild(...node('process.stdout.write("hello")'), { group })).resolves.toBe('hello')
        await expect(spawnChild(...node('process.stderr.write("boom"); process.exit(3)'), { group }))
            .rejects.toMatchObject({ code: 3, signal: null, stderr: 'boom' })
        await expect(spawnChild('nera-no-such-command-xyz', [], { group })).rejects.toMatchObject({ code: 'ENOENT' })
        const signal = AbortSignal.abort()
        await expect(spawnChild(...node(''), { group, signal })).rejects.toBe(signal.reason)
    })

    it('keeps all of a long output', async () => {
        const out = await spawnChild(...node('process.stdout.write("x".repeat(500000))'), { group: true })
        expect(out.length).toBe(500000)
    })

    it('kills the child and what it started on abort, and rejects with the abort reason', async () => {
        const { command, grandchild } = withGrandchild('setInterval(() => {}, 1000)')
        const controller = new AbortController()
        const running = spawnChild(...command, { group: true, signal: controller.signal })
        const pid = await grandchild()
        const reason = new Error('stop')
        controller.abort(reason)
        await expect(running).rejects.toBe(reason)
        await waitFor(() => !isRunning(pid))
        expect(getEventListeners(controller.signal, 'abort')).toEqual([])
    }, 15000)

    it.each([
        ['that holds its output open', 'inherit'],
        ['that holds nothing of it', 'ignore'],
    ])('kills what a child that has exited left behind, one %s', async (_title, stdio) => {
        const { command, grandchild } = withGrandchild('process.stdout.write("done", () => process.exit(0))', { stdio })
        const signal = new AbortController().signal
        await expect(spawnChild(...command, { group: true, signal })).resolves.toBe('done')
        const pid = await grandchild()
        await waitFor(() => !isRunning(pid))
        expect(getEventListeners(signal, 'abort')).toEqual([])
    }, 15000)

    it('does not wait for the output of a process that left the group', async () => {
        const { command, grandchild } = withGrandchild(
            'process.stdout.write("done", () => process.exit(0))',
            { detached: true },
        )
        await expect(spawnChild(...command, { group: true })).resolves.toBe('done')
        // Out of reach, and still running: only the wait for it has a limit.
        expect(isRunning(await grandchild())).toBe(true)
    }, 15000)
})
