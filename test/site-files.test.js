import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import path from 'node:path'
import fs from 'node:fs/promises'
import os from 'node:os'
import http from 'node:http'
import { getEventListeners } from 'node:events'
import { pathToFileURL } from 'node:url'
import { siteFiles as siteFilesFromApi } from '@nera-static/nera'
import { siteFiles } from '../src/site-files.js'
import { createSite } from '../src/scaffold.js'
import { isolatedNpmEnv, spawnChild } from '../src/npm.js'

const MINIMAL = path.resolve(import.meta.dirname, 'fixtures/starter-minimal')
const VARIANTS = path.resolve(import.meta.dirname, 'fixtures/starter-variants')

const LOCKFILE_ARGS = ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund']
// What the fake npm writes as the lockfile; no real one, so no registry.
const LOCKFILE_TEXT = '{"lockfileVersion":3}\n'

// `tmp` is where siteFiles makes its working folder, `sites` where the
// tests scaffold the folder they compare with.
let tmp, sites, stdout

beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'nera-site-files-test-'))
    sites = await fs.mkdtemp(path.join(os.tmpdir(), 'nera-site-files-sites-'))
    stdout = vi.spyOn(process.stdout, 'write')
})

afterEach(async () => {
    vi.restoreAllMocks()
    await fs.rm(tmp, { recursive: true, force: true })
    await fs.rm(sites, { recursive: true, force: true })
})

// A download stub over a starter folder, as createSite's tests use it.
const fetching = (dir) => vi.fn(async () => ({ dir, cleanup: async () => {} }))

// A fake npm: answers `--version`, and writes the lockfile for the lockfile
// step. Records every call.
const fakeNpm = ({ version = '10.9.2' } = {}) => {
    const calls = []
    const execNpm = async (args, options) => {
        calls.push({ args, options })
        if (args[0] === '--version') return `${version}\n`
        await fs.writeFile(path.join(options.cwd, 'package-lock.json'), LOCKFILE_TEXT)
        return ''
    }
    return { calls, execNpm }
}

const quiet = (projectName, options = {}) =>
    siteFiles(projectName, { tmpdir: tmp, log: () => {}, ...options })

// Every file under `dir` as `{ 'posix/path': Buffer }`, read with fs.readdir
// rather than the walker siteFiles uses.
const tree = async (dir) => {
    const entries = await fs.readdir(dir, { recursive: true, withFileTypes: true })
    const out = {}
    for (const entry of entries.filter((e) => e.isFile())) {
        const full = path.join(entry.parentPath, entry.name)
        out[path.relative(dir, full).split(path.sep).join('/')] = await fs.readFile(full)
    }
    return out
}

const asTree = (files) => Object.fromEntries(files.map(({ path: file, content }) => [file, content]))

// The folder createSite writes for the same options, as a tree.
const scaffolded = async (projectName, options = {}) => {
    const { dir, firstSteps } = await createSite(projectName, {
        cwd: sites,
        install: false,
        log: () => {},
        ...options,
    })
    return { tree: await tree(dir), firstSteps }
}

describe('siteFiles', () => {
    it.each([
        ['the bare scaffold', {}, null],
        ['a starter', { starter: 'minimal' }, MINIMAL],
        ['a starter with its default variant', { starter: 'variants' }, VARIANTS],
        ['a starter with a chosen variant', { starter: 'variants', variant: 'b' }, VARIANTS],
        ['a site name and language', { starter: 'minimal', name: 'Brot & Zeit', lang: 'de' }, MINIMAL],
    ])('gives createSite\'s own tree byte for byte: %s', async (_title, options, starterDir) => {
        const fetchStarter = starterDir ? fetching(starterDir) : undefined
        const expected = await scaffolded('my-site', { ...options, fetchStarter })
        const { files, firstSteps } = await quiet('my-site', { ...options, fetchStarter, lockfile: false })

        const got = asTree(files)
        expect(Object.keys(got).sort()).toEqual(Object.keys(expected.tree).sort())
        for (const [file, content] of Object.entries(expected.tree)) {
            expect(got[file].equals(content), file).toBe(true)
        }
        expect(firstSteps).toBe(expected.firstSteps)
        // The files createSite adds to every site are in the set.
        expect(Object.keys(got)).toEqual(
            expect.arrayContaining([
                'package.json',
                'AGENTS.md',
                'CLAUDE.md',
                '.gitignore',
                '.agents/skills/nera/SKILL.md',
                '.claude/skills/nera/SKILL.md',
                'config/app.yaml',
            ]),
        )
    })

    it('returns Buffers under posix paths, in the same order on every call', async () => {
        const first = await quiet('my-site', { lockfile: false })
        const second = await quiet('my-site', { lockfile: false })
        expect(first.files.map((f) => f.path)).toEqual(second.files.map((f) => f.path))
        expect(new Set(first.files.map((f) => f.path)).size).toBe(first.files.length)
        for (const { path: file, content } of first.files) {
            expect(Buffer.isBuffer(content), file).toBe(true)
            expect(file).not.toMatch(/\\|^\/|^\.\.?\//)
        }
    })

    it('names the package, the site and its language, and lays the chosen variant', async () => {
        const { files, firstSteps } = await quiet('brot-zeit', {
            starter: 'variants',
            variant: 'b',
            name: 'Brot & Zeit',
            lang: 'de',
            fetchStarter: fetching(VARIANTS),
            lockfile: false,
        })
        const got = asTree(files)
        const pkg = JSON.parse(got['package.json'].toString())
        expect(pkg.name).toBe('brot-zeit')
        expect(Object.keys(pkg.dependencies)).toEqual(
            expect.arrayContaining(['@nera-static/nera', '@nera-static/theme-beta', '@nera-static/plugin-beta']),
        )
        expect(pkg.dependencies).not.toHaveProperty('@nera-static/theme-alpha')
        const appYaml = got['config/app.yaml'].toString()
        expect(appYaml).toMatch(/^name: "Brot & Zeit"$/m)
        expect(appYaml).toMatch(/^lang: de$/m)
        expect(got['pages/menu.md'].equals(await fs.readFile(path.join(VARIANTS, 'variants/b/pages/menu.md')))).toBe(true)
        expect(got).not.toHaveProperty('pages/about.md')
        expect(Object.keys(got).filter((file) => file.startsWith('variants/'))).toEqual([])
        expect(firstSteps).toBe(
            (await scaffolded('other', { starter: 'variants', variant: 'b', fetchStarter: fetching(VARIANTS) })).firstSteps,
        )
    })

    it('gives the starter\'s First steps, and null without a starter', async () => {
        const withStarter = await quiet('my-site', { starter: 'minimal', fetchStarter: fetching(MINIMAL), lockfile: false })
        expect(withStarter.firstSteps).toMatch(/Edit `pages\/about\.md`/)
        expect((await quiet('my-site', { lockfile: false })).firstSteps).toBeNull()
    })

    it('keeps a binary file intact', async () => {
        // Every byte value, among them NUL and sequences that are no UTF-8.
        const bytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i))
        const starter = path.join(sites, 'starter-binary')
        await fs.cp(MINIMAL, starter, { recursive: true })
        await fs.mkdir(path.join(starter, 'assets', 'img'), { recursive: true })
        await fs.writeFile(path.join(starter, 'assets', 'img', 'pixel.bin'), bytes)

        const { files } = await quiet('my-site', { starter: 'minimal', fetchStarter: fetching(starter), lockfile: false })
        expect(asTree(files)['assets/img/pixel.bin'].equals(bytes)).toBe(true)
    })

    it('adds the package-lock.json npm resolves in the site folder, by default', async () => {
        const { calls, execNpm } = fakeNpm()
        const env = { PATH: '/shim' }
        const controller = new AbortController()
        const { files } = await quiet('my-site', { execNpm, env, signal: controller.signal })

        expect(calls.map((call) => call.args)).toEqual([['--version'], LOCKFILE_ARGS])
        const { options } = calls[1]
        // In the site's folder, under the working folder; npm's output piped,
        // so it reaches neither stdout nor stderr, and stdin closed.
        expect(path.basename(options.cwd)).toBe('my-site')
        expect(path.dirname(path.dirname(options.cwd))).toBe(tmp)
        expect(options.stdio).toEqual(['ignore', 'pipe', 'pipe'])
        for (const call of calls) {
            expect(call.options.env).toBe(env)
            expect(call.options.signal).toBe(controller.signal)
        }

        const got = asTree(files)
        expect(got['package-lock.json'].toString()).toBe(LOCKFILE_TEXT)
        // Everything else is the set without a lockfile.
        const without = asTree((await quiet('my-site', { lockfile: false })).files)
        expect(Object.keys(got).filter((file) => file !== 'package-lock.json').sort()).toEqual(Object.keys(without).sort())
        expect(got['package.json'].equals(without['package.json'])).toBe(true)
    })

    it('runs no npm at all with lockfile: false', async () => {
        const execNpm = vi.fn()
        const { files } = await quiet('my-site', { execNpm, lockfile: false })
        expect(execNpm).not.toHaveBeenCalled()
        expect(asTree(files)).not.toHaveProperty('package-lock.json')
    })

    it('refuses a theme, an invalid name and `.` before anything is written or run', async () => {
        const execNpm = vi.fn()
        await expect(quiet('my-site', { theme: 'blog', execNpm })).rejects.toThrow(/siteFiles takes no theme/)
        await expect(quiet('../evil', { execNpm })).rejects.toThrow(/Invalid project name/)
        await expect(quiet('.', { execNpm })).rejects.toThrow(/Invalid project name/)
        expect(execNpm).not.toHaveBeenCalled()
        expect(await fs.readdir(tmp)).toEqual([])
    })

    it('refuses an npm that cannot resolve a site\'s dependencies, before anything is written', async () => {
        const { calls, execNpm } = fakeNpm({ version: '10.8.2' })
        await expect(quiet('my-site', { execNpm })).rejects.toThrow(/npm 10\.8\.2 cannot install a Nera site/)
        expect(calls.map((call) => call.args)).toEqual([['--version']])
        expect(await fs.readdir(tmp)).toEqual([])
    })

    it('words that refusal for a library call: no `nera new` to run again', async () => {
        const refusal = await quiet('my-site', { execNpm: fakeNpm({ version: '10.8.2' }).execNpm })
            .catch((err) => err.message)
        expect(refusal).toMatch(/npm@10\.9`, then call siteFiles again\. Nothing was written\.$/)
        expect(refusal).not.toContain('nera new')
    })

    describe('leaves no folder behind', () => {
        it('after a result', async () => {
            await quiet('my-site', { execNpm: fakeNpm().execNpm })
            await quiet('my-site', { starter: 'minimal', fetchStarter: fetching(MINIMAL), lockfile: false })
            expect(await fs.readdir(tmp)).toEqual([])
        })

        it('when createSite rejects', async () => {
            await expect(
                quiet('my-site', { starter: 'variants', variant: 'zzz', fetchStarter: fetching(VARIANTS), lockfile: false }),
            ).rejects.toThrow(/zzz/)
            expect(await fs.readdir(tmp)).toEqual([])
        })

        it('when npm fails in the lockfile step, rejecting with npm\'s own error', async () => {
            const failure = new Error('Command failed: npm install (exit code 1)\nnpm error code ENOTFOUND')
            let siteDir
            const execNpm = async (args, { cwd }) => {
                if (args[0] === '--version') return '10.9.2\n'
                siteDir = cwd
                // The site is there while npm runs.
                await fs.access(path.join(cwd, 'package.json'))
                throw failure
            }
            await expect(quiet('my-site', { execNpm })).rejects.toBe(failure)
            expect(siteDir).toBeDefined()
            expect(await fs.readdir(tmp)).toEqual([])
        })

        it('when npm ends without a lockfile', async () => {
            const execNpm = async (args) => (args[0] === '--version' ? '10.9.2\n' : '')
            await expect(quiet('my-site', { execNpm })).rejects.toThrow(/npm wrote no package-lock\.json/)
            expect(await fs.readdir(tmp)).toEqual([])
        })

        it('after an abort during the lockfile step, rejecting with the signal\'s reason', async () => {
            const controller = new AbortController()
            const reason = new Error('stop')
            const execNpm = async (args, { cwd }) => {
                if (args[0] === '--version') return '10.9.2\n'
                // npm has started writing when the abort comes; the child's
                // own error is not what the caller gets.
                await fs.writeFile(path.join(cwd, 'package-lock.json'), '{')
                controller.abort(reason)
                throw new Error('killed')
            }
            await expect(quiet('my-site', { execNpm, signal: controller.signal })).rejects.toBe(reason)
            expect(await fs.readdir(tmp)).toEqual([])
        })

        it('after an abort while createSite runs', async () => {
            const controller = new AbortController()
            const reason = new Error('stop')
            const fetchStarter = async () => {
                controller.abort(reason)
                return { dir: MINIMAL, cleanup: async () => {} }
            }
            await expect(
                quiet('my-site', { starter: 'minimal', fetchStarter, signal: controller.signal, lockfile: false }),
            ).rejects.toBe(reason)
            expect(await fs.readdir(tmp)).toEqual([])
        })

        it('and makes none for a signal that is already aborted', async () => {
            const controller = new AbortController()
            const reason = new Error('stop')
            controller.abort(reason)
            const execNpm = vi.fn()
            await expect(quiet('my-site', { execNpm, signal: controller.signal })).rejects.toBe(reason)
            expect(execNpm).not.toHaveBeenCalled()
            expect(await fs.readdir(tmp)).toEqual([])
        })
    })

    it('resolves a local starter path against process.cwd(), not the working folder', async () => {
        const spec = `./${path.relative(process.cwd(), MINIMAL).split(path.sep).join('/')}`
        const { files } = await quiet('my-site', { starter: spec, lockfile: false })
        const got = asTree(files)
        expect(got['pages/about.md'].equals(await fs.readFile(path.join(MINIMAL, 'pages/about.md')))).toBe(true)
    })

    it('sends every line to log and nothing to stdout or stderr', async () => {
        const stderr = vi.spyOn(process.stderr, 'write')
        const lines = []
        await quiet('my-site', { execNpm: fakeNpm().execNpm, log: (line) => lines.push(line) })
        expect(lines.some((line) => line.startsWith('📦 Creating a new Nera site in '))).toBe(true)
        expect(lines).toContain('📦 Resolving dependencies for package-lock.json...')
        expect(stdout).not.toHaveBeenCalled()
        expect(stderr).not.toHaveBeenCalled()
    })

    it('logs none of createSite\'s closing lines: there is no folder to work in', async () => {
        const logged = async (run) => {
            const lines = []
            await run((line) => lines.push(line))
            return lines
        }
        const options = { starter: 'minimal', fetchStarter: fetching(MINIMAL) }
        const fromCreateSite = await logged((log) =>
            createSite('my-site', { ...options, cwd: tmp, install: false, log }))
        await fs.rm(path.join(tmp, 'my-site'), { recursive: true })
        const fromSiteFiles = await logged((log) => quiet('my-site', { ...options, lockfile: false, log }))

        // createSite ends with three lines about the folder; siteFiles logs
        // what createSite logs before them, with its own folder's path.
        const closing = fromCreateSite.slice(-3)
        expect(closing[0]).toBe('✅ Done!')
        expect(closing[1]).toContain('First steps')
        expect(closing[2]).toBe('👉 Next steps:\n  cd my-site\n  npm install\n  npm run dev\n')
        expect(fromSiteFiles.slice(1)).toEqual(fromCreateSite.slice(1, -3))
        expect(fromSiteFiles.join('\n')).not.toMatch(/Done!|Next steps|First steps|npm install|npm run dev|cd my-site/)
    })
})

describe('siteFiles from the @nera-static/nera entry point', () => {
    it('logs to stderr by default, never to stdout', async () => {
        const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
        const { files, firstSteps } = await siteFilesFromApi('my-site', {
            starter: 'minimal',
            fetchStarter: fetching(MINIMAL),
            execNpm: fakeNpm().execNpm,
            tmpdir: tmp,
        })
        expect(files.map((f) => f.path)).toEqual(expect.arrayContaining(['package.json', 'package-lock.json', 'pages/about.md']))
        expect(firstSteps).toMatch(/Edit `pages\/about\.md`/)
        expect(stderr.mock.calls.map(([chunk]) => chunk).join(''))
            .toContain('📦 Resolving dependencies for package-lock.json...')
        expect(stdout).not.toHaveBeenCalled()
        expect(await fs.readdir(tmp)).toEqual([])
    })
})

const SECRET = 'caller-token-that-must-stay-behind'

describe('siteFiles with isolateNpm', () => {
    let server

    afterEach(async () => {
        server?.closeAllConnections()
        await new Promise((resolve) => (server ? server.close(resolve) : resolve()))
        server = undefined
    })

    // A registry on localhost that knows no package, and what it was asked.
    const registry = async () => {
        const requests = []
        server = http.createServer((request, response) => {
            requests.push({ url: request.url, headers: request.headers })
            response.writeHead(404, { 'content-type': 'application/json' })
            response.end('{"error":"not found"}')
        })
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
        return { url: `http://127.0.0.1:${server.address().port}/`, requests }
    }

    // siteFiles in a process of its own whose env, home and project .npmrc all
    // hold a token for that registry. npm gets the real working directory of
    // the process that starts it, so stubbing process.cwd() proves nothing.
    // Resolves to the message siteFiles rejects with.
    const messageWithToken = async (url, options) => {
        const host = url.replace(/^http:/, '')
        const home = path.join(sites, 'home')
        const project = path.join(sites, 'project')
        for (const dir of [home, project]) {
            await fs.mkdir(dir)
            await fs.writeFile(path.join(dir, '.npmrc'), `${host}:_authToken=${SECRET}\n`)
        }
        await fs.writeFile(path.join(project, 'package.json'), '{}')
        const module = pathToFileURL(path.resolve(import.meta.dirname, '../src/site-files.js')).href
        const code = `
            import { siteFiles } from ${JSON.stringify(module)}
            const options = ${JSON.stringify({ ...options, tmpdir: tmp })}
            await siteFiles('my-site', { ...options, log: () => {} })
                .then(() => console.log('no error'), (err) => console.log(err.message))`
        return spawnChild(process.execPath, ['--input-type=module', '-e', code], {
            cwd: project,
            env: {
                PATH: process.env.PATH,
                HOME: home,
                NPM_TOKEN: SECRET,
                npm_config_registry: url,
                [`npm_config_${host}:_authToken`]: SECRET,
            },
        })
    }

    it.each([
        ['the lockfile step', {}, '/@nera-static%2fnera'],
        ['npm pack', { starter: 'missing', lockfile: false }, '/@nera-static%2fstarter-missing'],
    ])('sends the registry no token of the caller: %s', async (_title, options, asked) => {
        const { url, requests } = await registry()
        expect(await messageWithToken(url, { ...options, isolateNpm: true })).toMatch(/404/)

        expect(requests.map((request) => request.url)).toContain(asked)
        for (const { headers } of requests) {
            expect(headers.authorization).toBeUndefined()
            expect(JSON.stringify(headers)).not.toContain(SECRET)
        }
        expect(await fs.readdir(tmp)).toEqual([])
        // npm's cache and logs went to the working folder, not to the home.
        expect(await fs.readdir(path.join(sites, 'home'))).toEqual(['.npmrc'])
    }, 60000)

    it('is off by default: npm then uses the caller\'s own configuration', async () => {
        const { url, requests } = await registry()
        expect(await messageWithToken(url, { starter: 'missing', lockfile: false })).toMatch(/404/)
        expect(requests.map(({ headers }) => headers.authorization)).toContain(`Bearer ${SECRET}`)
    }, 60000)

    it('reads no .npmrc of a workspace root around the working folder', async () => {
        const { url, requests } = await registry()
        const inRoot = path.join(sites, 'tmp')
        await fs.mkdir(inRoot)
        await fs.writeFile(path.join(sites, 'package.json'), JSON.stringify({ workspaces: ['tmp/*/*'] }))
        await fs.writeFile(path.join(sites, '.npmrc'), `${url.replace(/^http:/, '')}:_authToken=${SECRET}\n`)
        const env = { PATH: process.env.PATH, npm_config_registry: url }
        await expect(quiet('my-site', { isolateNpm: true, env, tmpdir: inRoot })).rejects.toThrow(/404/)

        expect(requests.length).toBeGreaterThan(0)
        for (const { headers } of requests) expect(headers.authorization).toBeUndefined()
    }, 60000)

    it('gives every npm call the isolated env and a cwd in the working folder', async () => {
        const env = { PATH: process.env.PATH, HOME: sites, NPM_TOKEN: SECRET, npm_config_registry: 'http://mirror/' }
        const calls = []
        const execNpm = async (args, { cwd, env: npmEnv }) => {
            calls.push({ command: args[0], cwd, env: npmEnv, entries: await fs.readdir(cwd) })
            if (args[0] === '--version') return '10.9.2\n'
            if (args[0] === 'pack') throw new Error('no download in this test')
            await fs.writeFile(path.join(cwd, 'package-lock.json'), LOCKFILE_TEXT)
            return ''
        }
        const { files } = await quiet('my-site', { execNpm, env, isolateNpm: true })
        await expect(quiet('my-site', { execNpm, env, isolateNpm: true, starter: 'blank' }))
            .rejects.toThrow(/Could not download/)

        expect(calls.map((call) => call.command)).toEqual(['--version', 'install', '--version', 'pack'])
        for (const call of calls) {
            const workDir = path.join(tmp, path.relative(tmp, call.cwd).split(path.sep)[0])
            const scratch = path.join(workDir, '.nera-npm')
            expect(path.dirname(workDir)).toBe(tmp)
            expect(call.cwd).toBe(call.command === 'install' ? path.join(workDir, 'my-site') : scratch)
            // npm stops its search for a project .npmrc at a package.json.
            expect(call.entries).toContain('package.json')
            expect(call.entries).not.toContain('.npmrc')
            expect(call.env).toEqual(isolatedNpmEnv(scratch, env))
        }
        // Nothing of npm's own folder is in the set.
        expect(files.map((file) => file.path).filter((file) => file.includes('nera-npm'))).toEqual([])
        expect(asTree(files)['package-lock.json'].toString()).toBe(LOCKFILE_TEXT)
        expect(await fs.readdir(tmp)).toEqual([])
    })

    it('unpacks a downloaded starter inside the working folder', async () => {
        const calls = []
        const execNpm = async (args) => {
            calls.push(args)
            // What `npm pack` leaves: a tarball with the package in `package/`.
            const tarred = path.join(sites, 'tarred')
            await fs.cp(MINIMAL, path.join(tarred, 'package'), { recursive: true })
            await spawnChild('tar', ['-czf', 'starter.tgz', '-C', tarred, 'package'], { cwd: args.at(-1) })
            return ''
        }
        const { files } = await quiet('my-site', { starter: 'minimal', execNpm, isolateNpm: true, lockfile: false })
        const packDir = path.relative(tmp, calls[0].at(-1)).split(path.sep)
        expect(packDir[1]).toBe('.nera-npm')
        expect(asTree(files)['pages/about.md'].equals(await fs.readFile(path.join(MINIMAL, 'pages/about.md')))).toBe(true)
        expect(await fs.readdir(tmp)).toEqual([])
    })
})

describe('siteFiles with copyStarter', () => {
    let starter

    beforeEach(async () => {
        starter = path.join(sites, 'starter')
        await fs.cp(MINIMAL, starter, { recursive: true })
    })

    it('gives the same set as reading the starter in place', async () => {
        const inPlace = await quiet('my-site', { starter, lockfile: false })
        const copied = await quiet('my-site', { starter, lockfile: false, copyStarter: true })
        expect(copied).toEqual(inPlace)
        expect(await fs.readdir(tmp)).toEqual([])
    })

    it('reads the starter from the copy only', async () => {
        const read = vi.spyOn(fs, 'readFile')
        const copy = vi.spyOn(fs, 'cp')
        await quiet('my-site', { starter, lockfile: false, copyStarter: true })
        const root = await fs.realpath(starter)
        const outside = (calls) =>
            calls.map(([source]) => String(source))
                .filter((source) => source.startsWith(root) || source.startsWith(starter))
        expect(outside(read.mock.calls)).toEqual([])
        expect(outside(copy.mock.calls)).toEqual([root])
        expect(read.mock.calls.some(([source]) => String(source).includes('.nera-starter'))).toBe(true)
    })

    it('leaves out node_modules and symlinks', async () => {
        const secret = path.join(sites, 'secret.md')
        await fs.writeFile(secret, '## First steps\n\nsecret\n')
        await fs.rm(path.join(starter, 'README.md'))
        await fs.symlink(secret, path.join(starter, 'README.md'))
        const nested = path.join(starter, 'plugins', 'local', 'node_modules')
        await fs.mkdir(nested, { recursive: true })
        await fs.writeFile(path.join(nested, 'index.js'), '')
        await fs.writeFile(path.join(starter, 'plugins', 'local', 'index.js'), '')

        const { files, firstSteps } = await quiet('my-site', { starter, lockfile: false, copyStarter: true })
        expect(firstSteps).toBeNull()
        const paths = files.map((file) => file.path)
        expect(paths).toContain('plugins/local/index.js')
        expect(paths.filter((file) => file.includes('node_modules'))).toEqual([])
        // Without the option the link is followed and node_modules is copied.
        const inPlace = await quiet('my-site', { starter, lockfile: false })
        expect(inPlace.firstSteps).toContain('secret')
        expect(inPlace.files.map((file) => file.path)).toContain('plugins/local/node_modules/index.js')
    })

    it('takes a starter folder that is itself a link, also inside node_modules', async () => {
        const link = path.join(sites, 'node_modules', 'starter')
        await fs.mkdir(path.dirname(link))
        await fs.symlink(starter, link, 'junction')
        const { files } = await quiet('my-site', { starter: link, lockfile: false, copyStarter: true })
        expect(files.map((file) => file.path)).toContain('pages/about.md')
    })

    it('takes a starter installed from npm, under node_modules/@scope', async () => {
        const installed = path.join(sites, 'node_modules', '@nera-static', 'starter-minimal')
        await fs.cp(MINIMAL, installed, { recursive: true })
        const expected = await quiet('my-site', { starter, lockfile: false })
        for (const copyStarter of [true, false]) {
            expect(await quiet('my-site', { starter: installed, lockfile: false, copyStarter })).toEqual(expected)
        }
    })

    it('builds a project named like the folder of its starter', async () => {
        const { files } = await quiet('starter', { starter, lockfile: false, copyStarter: true })
        expect(JSON.parse(asTree(files)['package.json'].toString()).name).toBe('starter')
        expect(files.map((file) => file.path)).toContain('pages/about.md')
    })

    it('says which folder is missing, and copies no downloaded starter', async () => {
        await expect(quiet('my-site', { starter: path.join(sites, 'nowhere'), lockfile: false, copyStarter: true }))
            .rejects.toThrow(/Starter folder ".*nowhere" not found/)
        const copy = vi.spyOn(fs, 'cp')
        await quiet('my-site', {
            starter: 'minimal',
            fetchStarter: fetching(MINIMAL),
            lockfile: false,
            copyStarter: true,
        })
        expect(copy.mock.calls.filter(([, to]) => String(to).endsWith('.nera-starter'))).toEqual([])
        expect(await fs.readdir(tmp)).toEqual([])
    })
})

describe('siteFiles with lockfileTimeout', () => {
    let bin, server, pids

    beforeEach(async () => {
        bin = path.join(sites, 'bin')
        await fs.mkdir(bin)
        pids = []
    })

    afterEach(async () => {
        for (const pid of pids) if (isRunning(pid)) process.kill(pid, 'SIGKILL')
        server?.closeAllConnections()
        await new Promise((resolve) => (server ? server.close(resolve) : resolve()))
        server = undefined
    })

    const isRunning = (pid) => {
        try {
            return process.kill(pid, 0)
        } catch {
            return false
        }
    }

    const readPids = async () => {
        const text = await fs.readFile(path.join(sites, 'pids'), 'utf-8').catch(() => '')
        return text.endsWith('\n') ? text.trim().split(' ').map(Number) : []
    }

    // The pids fakeCommand wrote, once they are there.
    const startedPids = async () => {
        await vi.waitFor(async () => expect(await readPids()).toHaveLength(2), { timeout: 10000 })
        pids = await readPids()
        return pids
    }

    const expectGone = (started) =>
        vi.waitFor(() => expect(started.filter(isRunning)).toEqual([]), { timeout: 5000 })

    // An executable `name` on the PATH of `env()` that answers `--version` like
    // npm; for anything else it starts a child, writes both pids and runs `then`.
    const fakeCommand = (name, then) =>
        fs.writeFile(
            path.join(bin, name),
            `#!${process.execPath}
            if (process.argv[2] === '--version') {
                console.log('10.9.2')
            } else {
                const { spawn } = require('node:child_process')
                const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' })
                require('node:fs').writeFileSync(${JSON.stringify(path.join(sites, 'pids'))}, process.pid + ' ' + child.pid + '\\n')
                ${then}
            }`,
            { mode: 0o755 },
        )

    const HANG = 'setInterval(() => {}, 1000)'

    const env = () => ({ PATH: `${bin}${path.delimiter}${process.env.PATH}` })

    // A registry on localhost that answers with `respond`, and what it was asked.
    const registry = async (respond) => {
        const requests = []
        server = http.createServer((request, response) => {
            requests.push(request.url)
            respond(response)
        })
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
        const url = `http://127.0.0.1:${server.address().port}/`
        return { url, requests, env: { PATH: process.env.PATH, npm_config_registry: url } }
    }

    const openConnections = () =>
        new Promise((resolve, reject) => {
            server.getConnections((err, count) => (err ? reject(err) : resolve(count)))
        })

    const failureOf = (options) =>
        quiet('my-site', options).then(() => null, (err) => err)

    // An npm whose lockfile step ends with what `end(signal)` rejects with.
    const failingNpm = (end) => async (args, { signal }) =>
        args[0] === '--version' ? '10.9.2\n' : end(signal)

    const npmFailure = (stderr, code = 1) =>
        Object.assign(new Error('Command failed'), { code, signal: null, stdout: '', stderr })

    const aborted = (signal) =>
        new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))

    it('kills npm and its children when the time is up', async () => {
        await fakeCommand('npm', HANG)
        const running = failureOf({ env: env(), lockfileTimeout: 1500 })
        const started = await startedPids()
        const failure = await running
        expect(failure).toMatchObject({
            code: 'registry_timeout',
            message: 'The npm registry did not answer within 1.5 s.',
        })
        await expectGone(started)
        expect(await fs.readdir(tmp)).toEqual([])
    }, 20000)

    it('kills npm and its children on abort, rejecting with the signal\'s reason', async () => {
        await fakeCommand('npm', HANG)
        const controller = new AbortController()
        const reason = new Error('stop')
        const running = failureOf({ env: env(), lockfileTimeout: 60000, signal: controller.signal })
        const started = await startedPids()
        controller.abort(reason)
        expect(await running).toBe(reason)
        await expectGone(started)
        expect(getEventListeners(controller.signal, 'abort')).toEqual([])
        expect(await fs.readdir(tmp)).toEqual([])
    }, 20000)

    it('kills what an npm that failed left behind', async () => {
        await fakeCommand('npm', 'process.stderr.write("npm error boom\\n", () => process.exit(1))')
        const failure = await failureOf({ env: env(), lockfileTimeout: 60000 })
        expect(failure).toMatchObject({
            code: 'registry_failed',
            message: 'npm could not lock the site\'s dependencies: boom',
            cause: { code: 1, stderr: 'npm error boom\n' },
        })
        await expectGone(await startedPids())
        expect(await fs.readdir(tmp)).toEqual([])
    }, 20000)

    it.each([false, true])('kills tar and its children on abort (isolateNpm: %s)', async (isolateNpm) => {
        await fakeCommand('tar', HANG)
        const calls = []
        const execNpm = async (args, options) => {
            calls.push({ command: args[0], group: options.group })
            if (args[0] === '--version') return '10.9.2\n'
            await fs.writeFile(path.join(args.at(-1), 'starter.tgz'), '')
            return ''
        }
        const controller = new AbortController()
        const reason = new Error('stop')
        const running = failureOf({
            env: env(),
            execNpm,
            isolateNpm,
            starter: 'minimal',
            lockfileTimeout: 60000,
            signal: controller.signal,
        })
        const started = await startedPids()
        controller.abort(reason)
        expect(await running).toBe(reason)
        await expectGone(started)
        expect(calls).toEqual([
            { command: '--version', group: true },
            { command: 'pack', group: true },
        ])
        expect(await fs.readdir(tmp)).toEqual([])
    }, 20000)

    it('answers registry_timeout when the registry never answers, and leaves no connection open', async () => {
        const { requests, env: npmEnv } = await registry(() => {})
        const failure = await failureOf({ env: npmEnv, isolateNpm: true, lockfileTimeout: 3000 })
        expect(failure).toMatchObject({
            code: 'registry_timeout',
            message: 'The npm registry did not answer within 3 s.',
        })
        expect(requests.length).toBeGreaterThan(0)
        await vi.waitFor(async () => expect(await openConnections()).toBe(0))
        expect(await fs.readdir(tmp)).toEqual([])
    }, 30000)

    it('answers registry_failed with npm\'s reason when the registry fails', async () => {
        const { url, requests, env: npmEnv } = await registry((response) => {
            response.writeHead(500, { 'content-type': 'application/json' })
            response.end('{"error":"down"}')
        })
        const failure = await failureOf({ env: npmEnv, isolateNpm: true, lockfileTimeout: 60000 })
        expect(failure.code).toBe('registry_failed')
        // npm's own lines, without the pointer to its log in the removed folder.
        expect(failure.message).toBe(
            'npm could not lock the site\'s dependencies: code E500 ' +
                `500 Internal Server Error - GET ${url}@nera-static%2fnera - down`,
        )
        expect(failure.cause.code).toBe(1)
        expect(requests.length).toBeGreaterThan(0)
        expect(await fs.readdir(tmp)).toEqual([])
    }, 60000)

    it('repeats at most three lines and 300 characters of npm\'s reason', async () => {
        const reasonOf = async (error) => {
            const execNpm = failingNpm(async () => { throw error })
            const { code, message, cause } = await failureOf({ execNpm, lockfileTimeout: 60000 })
            expect({ code, cause }).toEqual({ code: 'registry_failed', cause: error })
            return message.replace('npm could not lock the site\'s dependencies: ', '')
        }
        expect(await reasonOf(npmFailure(`npm error ${'x'.repeat(400)}`))).toBe('x'.repeat(300))
        expect(await reasonOf(npmFailure('npm error a\nnpm error b\nnpm error c\nnpm error d'))).toBe('a b c')
        expect(await reasonOf(npmFailure('', 7))).toBe('npm exited with code 7.')
        expect(await reasonOf(Object.assign(npmFailure('', null), { signal: 'SIGKILL' }))).toBe('npm was killed by SIGKILL.')
    })

    it('keeps the error of an npm that cannot be started', async () => {
        // No npm in this PATH, and none next to it.
        expect(await failureOf({ env: { PATH: bin }, lockfileTimeout: 60000 }))
            .toMatchObject({ code: 'ENOENT', syscall: 'spawn npm' })
        expect(await fs.readdir(tmp)).toEqual([])
    })

    it('rejects with the caller\'s reason when an abort follows the timeout', async () => {
        const controller = new AbortController()
        const reason = new Error('stop')
        const execNpm = failingNpm(async (signal) => {
            await aborted(signal)
            controller.abort(reason)
            throw signal.reason
        })
        expect(await failureOf({ execNpm, lockfileTimeout: 20, signal: controller.signal })).toBe(reason)
    })

    it('reports npm\'s own failure when npm ended before the timeout reached it', async () => {
        const execNpm = failingNpm(async (signal) => {
            await aborted(signal)
            throw npmFailure('npm error code E500')
        })
        expect(await failureOf({ execNpm, lockfileTimeout: 20 })).toMatchObject({ code: 'registry_failed' })
    })

    it('gives the same set as without it, and leaves no timer or listener', async () => {
        const set = vi.spyOn(globalThis, 'setTimeout')
        const clear = vi.spyOn(globalThis, 'clearTimeout')
        const { signal } = new AbortController()
        const { execNpm } = fakeNpm()
        const lockfileTimeout = 2 ** 31 - 1
        const timed = await quiet('my-site', { execNpm, signal, lockfileTimeout })
        const timer = set.mock.results[set.mock.calls.findIndex(([, ms]) => ms === lockfileTimeout)].value
        expect(clear).toHaveBeenCalledWith(timer)
        expect(getEventListeners(signal, 'abort')).toEqual([])
        expect(timed).toEqual(await quiet('my-site', { execNpm }))
    })

    it('leaves the child\'s own error alone without the option', async () => {
        await fs.writeFile(
            path.join(bin, 'npm'),
            `#!${process.execPath}
            if (process.argv[2] === '--version') console.log('10.9.2')
            else process.stderr.write('npm error boom\\n', () => process.exit(1))`,
            { mode: 0o755 },
        )
        const failure = await failureOf({ env: env() })
        expect(failure).toMatchObject({ code: 1, stderr: 'npm error boom\n' })
        expect(failure.message).toMatch(/^Command failed: npm install /)
    })

    it.each([0, -1, 1.5, 2 ** 31, NaN, Infinity, '1000', null])(
        'refuses %s before anything is written or run',
        async (lockfileTimeout) => {
            const execNpm = vi.fn()
            const failure = await failureOf({ execNpm, lockfileTimeout })
            expect(failure).toBeInstanceOf(TypeError)
            expect(failure.message).toMatch(/^lockfileTimeout must be a whole number of milliseconds/)
            expect(execNpm).not.toHaveBeenCalled()
            expect(await fs.readdir(tmp)).toEqual([])
        },
    )
})
