import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import path from 'node:path'
import fs from 'node:fs/promises'
import os from 'node:os'
import { siteFiles as siteFilesFromApi } from '@nera-static/nera'
import { siteFiles } from '../src/site-files.js'
import { createSite } from '../src/scaffold.js'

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
