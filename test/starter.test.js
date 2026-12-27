import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import path from 'node:path'
import fs from 'node:fs/promises'
import fssync from 'node:fs'
import os from 'node:os'
import {
    validateStarterSpec,
    starterSource,
    packStarter,
    fetchStarter,
    readStarterManifest,
    applyStarter,
    listStarters,
    firstStepsSection,
    validateVariantId,
    pickVariant,
    starterSetsTheme,
} from '../src/starter.js'
import { BUNDLED_STARTERS } from '../src/starters.js'

const FIXTURE = path.resolve(import.meta.dirname, 'fixtures/starter-minimal')
const VARIANTS = path.resolve(import.meta.dirname, 'fixtures/starter-variants')

let workdir
let sharedTmp

// The temp folder is this file's own while a test runs: several tests list os.tmpdir()
// before and after a call to prove packStarter leaves no `nera-starter-*` folder, and
// other test files download starters into the shared one at the same time.
beforeEach(async () => {
    sharedTmp = process.env.TMPDIR
    workdir = await fs.mkdtemp(path.join(os.tmpdir(), 'nera-starter-test-'))
    process.env.TMPDIR = await fs.mkdtemp(path.join(workdir, 'tmp-'))
})

afterEach(async () => {
    if (sharedTmp === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = sharedTmp
    await fs.rm(workdir, { recursive: true, force: true })
})

describe('validateStarterSpec', () => {
    it('accepts the four forms', () => {
        for (const spec of [
            'blank',
            'my-blog',
            '@acme/starter-x',
            'nera-starter-x',
            'https://github.com/owner/repo',
            'https://github.com/owner/repo.git',
            'https://github.com/owner/repo#v1.2.0',
            'https://github.com/my-org/nera-starter-shop.git#feature/x',
            'github:owner/repo',
            'github:owner/repo#main',
            './my-starter',
            '../starters/x',
            '.',
            '/abs/path/to/starter',
            './node_modules/@nera-static/starter-blog',
            '/srv/app/node_modules/@nera-static/starter-blog',
        ]) {
            expect(validateStarterSpec(spec)).toBe(spec)
        }
    })

    it('refuses junk and unsafe values, naming the four forms', () => {
        for (const spec of [
            '',
            'a b',
            '-x',
            'Blank',
            '@acme',
            'foo; rm -rf /',
            'http://github.com/o/r',
            'https://gitlab.com/o/r',
            'https://github.com/o',
            'https://github.com/o/r#-x',
            'github:o',
            'git+ssh://git@github.com/o/r.git',
            'file:../x',
            undefined,
        ]) {
            expect(() => validateStarterSpec(spec)).toThrow(
                /Invalid starter .*starter name \(blank\).*package name.*GitHub URL.*local path/,
            )
        }
    })
})

describe('starterSource', () => {
    it.each([
        ['blank', { kind: 'npm', spec: '@nera-static/starter-blank' }],
        ['stack', { kind: 'npm', spec: '@nera-static/starter-stack' }],
        ['ansitz', { kind: 'npm', spec: '@nera-static/starter-ansitz' }],
        ['umwege', { kind: 'npm', spec: '@nera-static/starter-umwege' }],
        ['@acme/starter-x', { kind: 'npm', spec: '@acme/starter-x' }],
        ['nera-starter-x', { kind: 'npm', spec: 'nera-starter-x' }],
        ['https://github.com/o/r', { kind: 'npm', spec: 'github:o/r' }],
        ['https://github.com/o/r.git#ref', { kind: 'npm', spec: 'github:o/r#ref' }],
        ['github:o/r#v2', { kind: 'npm', spec: 'github:o/r#v2' }],
        ['./x', { kind: 'local', path: './x' }],
        ['/abs/x', { kind: 'local', path: '/abs/x' }],
        ['/abs/node_modules/@acme/x', { kind: 'local', path: '/abs/node_modules/@acme/x' }],
    ])('%s', (spec, expected) => {
        expect(starterSource(spec)).toEqual(expected)
    })
})

describe('packStarter', () => {
    let log
    beforeEach(() => {
        log = vi.spyOn(console, 'log').mockImplementation(() => {})
    })
    afterEach(() => log.mockRestore())

    // Stands in for `npm pack` + `tar`: writes a tarball name, then
    // "extracts" the fixture to <out>/package, resolving `-C` against the
    // call's cwd the way tar does.
    const fakeExec = (calls, optionsSeen = []) => (cmd, args, options = {}) => {
        calls.push([cmd, ...args])
        optionsSeen.push(options)
        if (cmd === 'npm') {
            const dest = args[args.indexOf('--pack-destination') + 1]
            fssync.writeFileSync(path.join(dest, 'starter-1.0.0.tgz'), '')
        } else if (cmd === 'tar') {
            const out = path.resolve(options.cwd ?? process.cwd(), args[args.indexOf('-C') + 1])
            fssync.cpSync(FIXTURE, path.join(out, 'package'), { recursive: true })
        }
    }

    it('packs with --ignore-scripts, extracts package/ and cleans up', async () => {
        const calls = []
        const { dir, cleanup } = await packStarter('github:o/r#v1', { exec: fakeExec(calls) })

        expect(calls[0].slice(0, 4)).toEqual(['npm', 'pack', 'github:o/r#v1', '--ignore-scripts'])
        expect(log).toHaveBeenCalledWith('📦 Downloading the starter "github:o/r#v1"...')
        expect(path.basename(dir)).toBe('package')
        expect((await readStarterManifest(dir)).nera.starter.label).toBe('Minimal')

        const tmp = path.dirname(path.dirname(dir))
        expect(path.dirname(tmp)).toBe(os.tmpdir())
        await cleanup()
        expect(fssync.existsSync(tmp)).toBe(false)
    })

    // No drive letter ever reaches tar (Git-for-Windows' GNU tar reads `C:`
    // as a remote host): it runs in the pack folder with relative paths only.
    it('runs tar inside the pack folder with relative paths', async () => {
        const calls = []
        const optionsSeen = []
        const { dir, cleanup } = await packStarter('github:o/r#v1', { exec: fakeExec(calls, optionsSeen) })
        const tmp = path.dirname(path.dirname(dir))

        expect(calls[1]).toEqual(['tar', '-xzf', 'starter-1.0.0.tgz', '-C', '../out'])
        expect(optionsSeen[1]).toEqual({ cwd: path.join(tmp, 'pack'), stdio: 'pipe', env: process.env })
        await cleanup()
    })

    it('hands env and signal to npm pack and tar, process.env by default', async () => {
        const env = { PATH: '/shim/bin' }
        const signal = new AbortController().signal
        const optionsSeen = []
        const { cleanup } = await packStarter('github:o/r#v1', {
            exec: fakeExec([], optionsSeen),
            env,
            signal,
        })
        expect(optionsSeen.map((o) => [o.env, o.signal])).toEqual([[env, signal], [env, signal]])
        await cleanup()

        const defaults = []
        await (await packStarter('github:o/r#v1', { exec: fakeExec([], defaults) })).cleanup()
        expect(defaults.map((o) => o.env)).toEqual([process.env, process.env])
    })

    // A real async exec that aborts mid-download: whatever npm pack rejects
    // with, the caller gets the abort reason, not "Could not download".
    it('rejects with the abort reason mid-pack and leaves no temp folder', async () => {
        const before = await fs.readdir(os.tmpdir())
        const controller = new AbortController()
        const reason = new DOMException('cancelled', 'AbortError')
        const exec = vi.fn(async (cmd) => {
            controller.abort(reason)
            const err = new Error(`Command failed: ${cmd}`)
            err.stderr = 'npm error 404 Not Found\n'
            throw err
        })
        await expect(
            packStarter('github:o/r#v1', { exec, signal: controller.signal }),
        ).rejects.toBe(reason)
        expect(exec).toHaveBeenCalledTimes(1)
        const after = await fs.readdir(os.tmpdir())
        expect(after.filter((n) => n.startsWith('nera-starter-') && !before.includes(n))).toEqual([])
    })

    it('rejects with the abort reason when the signal aborts during tar', async () => {
        const before = await fs.readdir(os.tmpdir())
        const controller = new AbortController()
        const pack = fakeExec([])
        const exec = async (cmd, args, options) => {
            await pack(cmd, args, options)
            if (cmd === 'tar') controller.abort()
        }
        const err = await packStarter('github:o/r#v1', { exec, signal: controller.signal }).catch((e) => e)
        expect(err.name).toBe('AbortError')
        const after = await fs.readdir(os.tmpdir())
        expect(after.filter((n) => n.startsWith('nera-starter-') && !before.includes(n))).toEqual([])
    })

    it('rejects with the abort reason when tar fails after an abort', async () => {
        const controller = new AbortController()
        const reason = new Error('cancelled')
        const pack = fakeExec([])
        const exec = async (cmd, args, options) => {
            await pack(cmd, args, options)
            if (cmd === 'tar') {
                controller.abort(reason)
                throw new Error('tar: Unexpected EOF')
            }
        }
        await expect(packStarter('github:o/r#v1', { exec, signal: controller.signal })).rejects.toBe(reason)
    })

    it('starts nothing when the signal is already aborted', async () => {
        const exec = vi.fn()
        const signal = AbortSignal.abort()
        await expect(packStarter('github:o/r#v1', { exec, signal })).rejects.toBe(signal.reason)
        expect(exec).not.toHaveBeenCalled()
        expect(log).not.toHaveBeenCalled()
    })

    it('removes the temp folder when tar fails', async () => {
        const before = await fs.readdir(os.tmpdir())
        const pack = fakeExec([])
        const exec = (cmd, args, options) => {
            if (cmd === 'tar') throw new Error('tar: Error opening archive')
            return pack(cmd, args, options)
        }
        await expect(packStarter('github:o/r#v1', { exec })).rejects.toThrow('tar: Error opening archive')
        const after = await fs.readdir(os.tmpdir())
        expect(after.filter((n) => n.startsWith('nera-starter-') && !before.includes(n))).toEqual([])
    })

    // The default exec for real: npm (through src/npm.js) packs the local
    // fixture folder, offline, and the system tar unpacks it.
    it('packs and unpacks a local folder with the real npm and tar', async () => {
        const { dir, cleanup } = await packStarter(FIXTURE, { spec: 'minimal' })

        expect(path.basename(dir)).toBe('package')
        expect((await readStarterManifest(dir)).nera.starter.label).toBe('Minimal')
        await cleanup()
        expect(fssync.existsSync(path.dirname(path.dirname(dir)))).toBe(false)
    }, 30000)

    it('drops the symlinks of a downloaded starter and leaves their targets alone', async () => {
        const outside = path.join(workdir, 'outside')
        await fs.mkdir(outside)
        await fs.writeFile(path.join(outside, 'secret.md'), '## First steps\n\nsecret\n')
        const pack = fakeExec([])
        const exec = (cmd, args, options) => {
            pack(cmd, args, options)
            if (cmd !== 'tar') return
            const unpacked = path.resolve(options.cwd, '../out/package')
            fssync.rmSync(path.join(unpacked, 'README.md'), { force: true })
            fssync.symlinkSync(path.join(outside, 'secret.md'), path.join(unpacked, 'README.md'))
            fssync.symlinkSync(outside, path.join(unpacked, 'pages', 'linked'), 'junction')
        }
        const { dir, cleanup } = await fetchStarter('nera-starter-x', {
            pack: (spec, options) => packStarter(spec, { ...options, exec }),
        })

        expect(await fs.readdir(dir)).not.toContain('README.md')
        expect(await fs.readdir(path.join(dir, 'pages'))).not.toContain('linked')
        expect((await readStarterManifest(dir)).nera.starter.label).toBe('Minimal')
        expect(await fs.readdir(outside)).toEqual(['secret.md'])
        await cleanup()
    })

    it('says the starter could not be downloaded and leaves no temp folder', async () => {
        const before = await fs.readdir(os.tmpdir())
        const exec = () => {
            const err = new Error('Command failed')
            err.stderr = 'npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/@nera-static%2fstarter-nope\n'
            throw err
        }
        await expect(packStarter('@nera-static/starter-nope', { spec: 'nope', exec })).rejects.toThrow(
            'Could not download the starter "nope" (npm pack @nera-static/starter-nope failed: ' +
                '404 Not Found - GET https://registry.npmjs.org/@nera-static%2fstarter-nope). ' +
                'Check the starter name for typos and your network',
        )
        const after = await fs.readdir(os.tmpdir())
        expect(after.filter((n) => n.startsWith('nera-starter-') && !before.includes(n))).toEqual([])
    })
})

describe('the reason a failed download gives', () => {
    const messageFor = (stderr) =>
        packStarter('nera-starter-x', {
            exec: () => {
                throw Object.assign(new Error('Command failed'), { stderr })
            },
        }).then(() => 'no error', (err) => err.message)

    it.each([
        ['the prefix of older npm versions', 'npm ERR! code E404\nnpm ERR! 404 Not Found\n', ': 404 Not Found'],
        ['the first line after code and errno', 'npm error code 128\nnpm error errno 128\nnpm error git failed\nnpm error more\n', ': git failed'],
        ['none when npm names only its code and its log', 'npm error code E500\nnpm error A complete log of this run can be found in: /x.log\n', ''],
        ['none without output', undefined, ''],
    ])('is %s', async (_, stderr, reason) => {
        expect(await messageFor(stderr)).toBe(
            `Could not download the starter "nera-starter-x" (npm pack nera-starter-x failed${reason}). ` +
                'Check the starter name for typos and your network connection, then run `nera new` again.',
        )
    })
})

describe('fetchStarter', () => {
    it('reads a local path in place, relative to cwd', async () => {
        const rel = path.relative(workdir, FIXTURE)
        const spec = rel.startsWith('.') ? rel : `./${rel}`
        const { dir, cleanup } = await fetchStarter(spec, { cwd: workdir })
        expect(dir).toBe(FIXTURE)
        await cleanup()
        expect(fssync.existsSync(FIXTURE)).toBe(true)
    })

    it('says where it looked for a missing local starter', async () => {
        await expect(fetchStarter('./nope', { cwd: workdir })).rejects.toThrow(
            /Starter folder "\.\/nope" not found \(looked in .*nope\)/,
        )
    })

    it('hands package and GitHub specs to pack in npm form', async () => {
        const pack = vi.fn(async () => ({ dir: FIXTURE, cleanup: async () => {} }))
        await fetchStarter('blank', { pack })
        await fetchStarter('https://github.com/o/r.git#main', { pack })
        expect(pack.mock.calls.map((c) => c[0])).toEqual([
            '@nera-static/starter-blank',
            'github:o/r#main',
        ])
    })

    it('passes its log on to pack', async () => {
        const log = () => {}
        const pack = vi.fn(async () => ({ dir: FIXTURE, cleanup: async () => {} }))
        await fetchStarter('blank', { pack, log })
        expect(pack).toHaveBeenCalledWith('@nera-static/starter-blank', { spec: 'blank', log, dropSymlinks: true })
    })

    it('passes env and signal on to pack', async () => {
        const env = { PATH: '/shim/bin' }
        const signal = new AbortController().signal
        const pack = vi.fn(async () => ({ dir: FIXTURE, cleanup: async () => {} }))
        await fetchStarter('blank', { pack, env, signal })
        expect(pack.mock.calls[0][1]).toMatchObject({ env, signal })
    })

    it('refuses an aborted signal before reading or downloading anything', async () => {
        const pack = vi.fn()
        const signal = AbortSignal.abort()
        await expect(fetchStarter('blank', { pack, signal })).rejects.toBe(signal.reason)
        expect(pack).not.toHaveBeenCalled()
    })
})

describe('injected log', () => {
    let consoleLog
    beforeEach(() => {
        consoleLog = vi.spyOn(console, 'log')
    })
    afterEach(() => consoleLog.mockRestore())

    it('packStarter writes its message to log, not the console', async () => {
        const lines = []
        const exec = (cmd, args, options) => {
            if (cmd === 'npm') {
                const dest = args[args.indexOf('--pack-destination') + 1]
                fssync.writeFileSync(path.join(dest, 'starter-1.0.0.tgz'), '')
            } else {
                const out = path.resolve(options.cwd, args[args.indexOf('-C') + 1])
                fssync.cpSync(FIXTURE, path.join(out, 'package'), { recursive: true })
            }
        }
        const { cleanup } = await packStarter('github:o/r', { log: (l) => lines.push(l), exec })
        await cleanup()
        expect(lines).toEqual(['📦 Downloading the starter "github:o/r"...'])
        expect(consoleLog).not.toHaveBeenCalled()
    })

    it('applyStarter writes its message to log, not the console', async () => {
        const lines = []
        await fs.writeFile(path.join(workdir, 'package.json'), '{"name":"site"}')
        await applyStarter(workdir, FIXTURE, { log: (l) => lines.push(l) })
        expect(lines).toEqual(['  ✓ Applied the "Minimal" starter (nera-starter-minimal)'])
        expect(consoleLog).not.toHaveBeenCalled()
    })
})

describe('readStarterManifest', () => {
    it('refuses a package without nera.starter', async () => {
        await fs.writeFile(path.join(workdir, 'package.json'), '{"name":"x"}')
        await expect(readStarterManifest(workdir, './x')).rejects.toThrow(
            '"./x" is not a Nera starter: its package.json has no `nera.starter` field.',
        )
    })

    it('refuses a nera.starter that is not a mapping', async () => {
        await fs.writeFile(path.join(workdir, 'package.json'), '{"name":"x","nera":{"starter":["blog"]}}')
        await expect(readStarterManifest(workdir, './x')).rejects.toThrow('has no `nera.starter` field')
    })

    it('refuses a folder without package.json', async () => {
        await expect(readStarterManifest(workdir, './x')).rejects.toThrow(
            /"\.\/x" is not a Nera starter: it has no readable package\.json/,
        )
    })
})

// A manifest with variants, for the rules readStarterManifest enforces.
const variantsManifest = (starter, dependencies = { '@nera-static/theme-a': '^1.0.0' }) => ({
    name: 'x',
    nera: {
        starter: {
            label: 'X',
            default: 'a',
            variants: [{ id: 'a', label: 'A', dependencies: ['@nera-static/theme-a'] }],
            ...starter,
        },
    },
    dependencies,
})

describe('readStarterManifest with variants', () => {
    const refuses = async (manifest, message) => {
        await fs.writeFile(path.join(workdir, 'package.json'), JSON.stringify(manifest))
        await expect(readStarterManifest(workdir, './x')).rejects.toThrow(
            `"./x" is not a valid Nera starter: ${message}.`,
        )
    }

    it('accepts the fixture and a variant without dependencies or description', async () => {
        expect((await readStarterManifest(VARIANTS)).nera.starter.default).toBe('a')
        await fs.writeFile(
            path.join(workdir, 'package.json'),
            JSON.stringify(variantsManifest({ variants: [{ id: 'a', label: 'A' }] })),
        )
        expect((await readStarterManifest(workdir)).nera.starter.variants).toHaveLength(1)
    })

    it('refuses variants that are no non-empty list', async () => {
        await refuses(variantsManifest({ variants: [] }), '`nera.starter.variants` must be a non-empty list')
        await refuses(variantsManifest({ variants: { a: {} } }), '`nera.starter.variants` must be a non-empty list')
    })

    it('refuses a variant that is no mapping or has a malformed id', async () => {
        await refuses(variantsManifest({ variants: ['a'] }), '`nera.starter.variants[0]` must be a mapping')
        for (const id of ['A', '-a', 'a b', 'a_b', '', 3, undefined]) {
            await refuses(
                variantsManifest({ variants: [{ id, label: 'A' }] }),
                '`nera.starter.variants[0]`.id must be lowercase letters, digits and dashes',
            )
        }
    })

    it('refuses a duplicate id, a missing label and a description that is no text', async () => {
        await refuses(
            variantsManifest({ variants: [{ id: 'a', label: 'A' }, { id: 'a', label: 'B' }] }),
            'the variant id "a" is declared twice',
        )
        await refuses(variantsManifest({ variants: [{ id: 'a', label: ' ' }] }), 'the variant "a" needs a label')
        await refuses(
            variantsManifest({ variants: [{ id: 'a', label: 'A', description: 3 }] }),
            'the description of the variant "a" must be text',
        )
    })

    it('refuses variant dependencies that are no list of names or missing from dependencies', async () => {
        await refuses(
            variantsManifest({ variants: [{ id: 'a', label: 'A', dependencies: { x: '^1' } }] }),
            'the dependencies of the variant "a" must be a list of package names',
        )
        await refuses(
            variantsManifest({ variants: [{ id: 'a', label: 'A', dependencies: ['@nera-static/theme-b'] }] }),
            'the variant "a" names "@nera-static/theme-b", which is not in the package\'s `dependencies`',
        )
    })

    it('refuses a missing default, a default naming no variant, and a default without variants', async () => {
        await refuses(
            variantsManifest({ default: undefined }),
            '`nera.starter.default` must name the variant taken without a choice',
        )
        await refuses(
            variantsManifest({ default: 'b' }),
            '`nera.starter.default` names "b", which is no declared variant',
        )
        await refuses(
            { name: 'x', nera: { starter: { label: 'X', default: 'a' } } },
            '`nera.starter.default` names a variant, but there is no `nera.starter.variants`',
        )
    })
})

describe('validateVariantId', () => {
    it('accepts lowercase letters, digits and dashes', () => {
        for (const id of ['a', 'werkbank', 'look-2', '0']) expect(validateVariantId(id)).toBe(id)
    })

    it('refuses anything else', () => {
        for (const id of ['', 'Crust', '-a', 'a_b', 'a/b', '../a', undefined]) {
            expect(() => validateVariantId(id)).toThrow(
                /^Invalid variant .*lowercase letters, digits and dashes/,
            )
        }
    })
})

describe('pickVariant', () => {
    let pkg
    let minimal
    beforeEach(async () => {
        pkg = await readStarterManifest(VARIANTS)
        minimal = await readStarterManifest(FIXTURE)
    })

    it('takes the variant asked for, without asking', async () => {
        const chooseVariant = vi.fn()
        expect(await pickVariant(pkg, { variant: 'b', chooseVariant })).toBe('b')
        expect(chooseVariant).not.toHaveBeenCalled()
    })

    it('refuses an unknown id, listing the ids', async () => {
        await expect(pickVariant(pkg, { variant: 'c' })).rejects.toThrow(
            'The starter "Variants" has no variant "c". Choose one of: a, b.',
        )
    })

    it('refuses a malformed id', async () => {
        await expect(pickVariant(pkg, { variant: '../b' })).rejects.toThrow(/^Invalid variant "\.\.\/b"/)
    })

    it('asks chooseVariant when no variant is given, with label, variants and default', async () => {
        const chooseVariant = vi.fn(async () => 'b')
        expect(await pickVariant(pkg, { chooseVariant })).toBe('b')
        expect(chooseVariant).toHaveBeenCalledWith({
            label: 'Variants',
            variants: pkg.nera.starter.variants,
            default: 'a',
        })
    })

    it('refuses an id chooseVariant returns that the starter does not declare', async () => {
        await expect(pickVariant(pkg, { chooseVariant: () => 'c' })).rejects.toThrow(
            'has no variant "c"',
        )
    })

    it('takes the default without variant and chooseVariant', async () => {
        expect(await pickVariant(pkg)).toBe('a')
        expect(await pickVariant(pkg, { variant: null })).toBe('a')
    })

    it('returns null for a starter without variants and never asks', async () => {
        const chooseVariant = vi.fn()
        expect(await pickVariant(minimal, { chooseVariant })).toBeNull()
        expect(chooseVariant).not.toHaveBeenCalled()
    })

    it('refuses a variant for a starter without variants', async () => {
        await expect(pickVariant(minimal, { variant: 'a' })).rejects.toThrow(
            'This starter has no variants; leave out --variant.',
        )
    })
})

describe('starterSetsTheme', () => {
    it('reads the root config/app.yaml without a variant', async () => {
        expect(await starterSetsTheme(FIXTURE)).toBe(false)
        expect(await starterSetsTheme(VARIANTS)).toBe(false)
    })

    it('reads the variant config/app.yaml first', async () => {
        expect(await starterSetsTheme(VARIANTS, 'a')).toBe(false)
        expect(await starterSetsTheme(VARIANTS, 'b')).toBe(true)
    })

    it('falls back to the root config/app.yaml when the variant has none', async () => {
        const dir = path.join(workdir, 'starter')
        await fs.mkdir(path.join(dir, 'config'), { recursive: true })
        await fs.mkdir(path.join(dir, 'variants', 'a', 'pages'), { recursive: true })
        await fs.writeFile(path.join(dir, 'config', 'app.yaml'), 'theme: shared\n')
        expect(await starterSetsTheme(dir, 'a')).toBe(true)
    })
})

describe('applyStarter with a variant', () => {
    let site
    const read = (...p) => fs.readFile(path.join(site, ...p), 'utf-8')
    const has = (...p) => fssync.existsSync(path.join(site, ...p))
    const siteDeps = async () => JSON.parse(await read('package.json')).dependencies

    beforeEach(async () => {
        site = path.join(workdir, 'site')
        await fs.mkdir(site)
        await fs.writeFile(
            path.join(site, 'package.json'),
            JSON.stringify({ name: 'site', dependencies: { '@nera-static/nera': '^1.0.0' } }),
        )
    })

    it('lays variant b over the shared files, b winning, and takes only its dependencies', async () => {
        const lines = []
        const firstSteps = await applyStarter(site, VARIANTS, { log: (l) => lines.push(l), variant: 'b' })

        expect(await read('pages', 'index.md')).toContain('Beta home')
        expect(await read('pages', 'imprint.md')).toContain('The shared imprint.')
        expect(has('pages', 'menu.md')).toBe(true)
        expect(has('pages', 'about.md')).toBe(false)
        expect(await read('config', 'app.yaml')).toContain('theme: beta')
        expect(has('config', 'navigation.yaml')).toBe(true)
        expect(has('variants')).toBe(false)
        expect(has('README.md')).toBe(false)
        expect(JSON.parse(await read('package.json')).name).toBe('site')

        expect(await siteDeps()).toEqual({
            '@nera-static/nera': '^1.0.0',
            '@nera-static/plugin-beta': '^3.0.0',
            '@nera-static/plugin-navigation': '^1.0.0',
            '@nera-static/theme-beta': '^2.0.0',
        })
        expect(firstSteps).toBe('## First steps\n\nPut your menu into `pages/menu.md`.')
        expect(lines).toEqual([
            '  ✓ Applied the "Variants" starter, look "Beta" (nera-starter-variants)',
        ])
    })

    it('gives variant a its own files and dependencies, and the root First steps', async () => {
        const firstSteps = await applyStarter(site, VARIANTS, { log: () => {}, variant: 'a' })

        expect(await read('pages', 'index.md')).toContain('Shared home')
        expect(has('pages', 'about.md')).toBe(true)
        expect(has('pages', 'menu.md')).toBe(false)
        expect(await read('config', 'app.yaml')).not.toContain('theme:')
        expect(await siteDeps()).toEqual({
            '@nera-static/nera': '^1.0.0',
            '@nera-static/plugin-navigation': '^1.0.0',
            '@nera-static/theme-alpha': '^1.0.0',
        })
        expect(firstSteps).toBe('## First steps\n\nEdit `pages/imprint.md` with your address.')
    })

    it('lays the default variant over the shared files when no variant is given', async () => {
        const lines = []
        await applyStarter(site, VARIANTS, { log: (l) => lines.push(l) })
        expect(has('pages', 'about.md')).toBe(true)
        expect(await siteDeps()).not.toHaveProperty('@nera-static/theme-beta')
        expect(lines).toEqual([
            '  ✓ Applied the "Variants" starter, look "Alpha" (nera-starter-variants)',
        ])
    })

    it('keeps a dependency two variants name for either of them', async () => {
        const dir = path.join(workdir, 'starter')
        await fs.mkdir(dir)
        const manifest = variantsManifest(
            {
                variants: [
                    { id: 'a', label: 'A', dependencies: ['@nera-static/theme-a', 'p-both'] },
                    { id: 'b', label: 'B', dependencies: ['p-both'] },
                ],
            },
            { '@nera-static/theme-a': '^1.0.0', 'p-both': '^2.0.0' },
        )
        await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify(manifest))
        await applyStarter(site, dir, { log: () => {}, variant: 'b' })
        expect(await siteDeps()).toEqual({ '@nera-static/nera': '^1.0.0', 'p-both': '^2.0.0' })
    })

    it('refuses an unknown variant before writing anything', async () => {
        await expect(applyStarter(site, VARIANTS, { log: () => {}, variant: 'c' })).rejects.toThrow(
            'has no variant "c". Choose one of: a, b.',
        )
        expect(await fs.readdir(site)).toEqual(['package.json'])
    })

    it('does not follow symlinks in a variant, nor a symlinked variant folder', async () => {
        const dir = path.join(workdir, 'starter')
        await fs.cp(VARIANTS, dir, { recursive: true })
        const outside = path.join(workdir, 'outside')
        await fs.mkdir(path.join(outside, 'pages'), { recursive: true })
        await fs.writeFile(path.join(outside, 'pages', 'secret.md'), 'secret')
        await fs.symlink(path.join(outside, 'pages', 'secret.md'), path.join(dir, 'variants', 'b', 'pages', 'link.md'))
        await fs.rm(path.join(dir, 'variants', 'a'), { recursive: true })
        await fs.symlink(outside, path.join(dir, 'variants', 'a'))

        await applyStarter(site, dir, { log: () => {}, variant: 'b' })
        expect(has('pages', 'menu.md')).toBe(true)
        expect(has('pages', 'link.md')).toBe(false)

        await fs.rm(site, { recursive: true })
        await fs.mkdir(site)
        await fs.writeFile(path.join(site, 'package.json'), '{"name":"site"}')
        await applyStarter(site, dir, { log: () => {}, variant: 'a' })
        expect(has('pages', 'secret.md')).toBe(false)
        expect(has('pages', 'index.md')).toBe(true)
    })

    it('ignores a variants/ folder of a starter that declares no variants', async () => {
        const dir = path.join(workdir, 'starter')
        await fs.cp(FIXTURE, dir, { recursive: true })
        await fs.mkdir(path.join(dir, 'variants', 'a', 'pages'), { recursive: true })
        await fs.writeFile(path.join(dir, 'variants', 'a', 'pages', 'extra.md'), 'extra')

        const lines = []
        const firstSteps = await applyStarter(site, dir, { log: (l) => lines.push(l) })
        expect(has('pages', 'extra.md')).toBe(false)
        expect(has('variants')).toBe(false)
        expect(await siteDeps()).toEqual({
            '@nera-static/nera': '^1.0.0',
            '@nera-static/plugin-navigation': '^1.0.0',
        })
        expect(firstSteps).toMatch(/^## First steps\n\nEdit `pages\/about\.md`/)
        expect(lines).toEqual(['  ✓ Applied the "Minimal" starter (nera-starter-minimal)'])
        await expect(applyStarter(site, dir, { log: () => {}, variant: 'a' })).rejects.toThrow(
            'This starter has no variants; leave out --variant.',
        )
    })
})

describe('firstStepsSection', () => {
    const README = [
        '# Blog starter',
        '',
        '[![npm version](https://img.shields.io/npm/v/x)](https://www.npmjs.com/package/x)',
        '',
        '## First steps',
        '',
        '1. Edit `config/app.yaml`.',
        '',
        '### Writing posts',
        '',
        'Add a file to `pages/posts/`.',
        '',
        '## License',
        '',
        'MIT',
    ].join('\n')

    it('returns the section without badges or other sections', () => {
        expect(firstStepsSection(README)).toBe(
            '## First steps\n\n1. Edit `config/app.yaml`.\n\n' +
                '### Writing posts\n\nAdd a file to `pages/posts/`.',
        )
    })

    it('runs the last section to the end of the file', () => {
        expect(firstStepsSection('# X\n\n## First steps\n\nRun it.\n\n')).toBe(
            '## First steps\n\nRun it.',
        )
    })

    it('returns null when there is no First steps section', () => {
        expect(firstStepsSection('# X\n\n## Next steps\n\nRun it.\n')).toBeNull()
        expect(firstStepsSection('')).toBeNull()
        expect(firstStepsSection('### First steps\n\nToo deep.\n')).toBeNull()
    })

    it('reads a CRLF README and returns LF', () => {
        expect(firstStepsSection(README.replace(/\n/g, '\r\n'))).toBe(firstStepsSection(README))
    })

    it('ignores headings inside fenced code blocks', () => {
        const readme = [
            '# X',
            '',
            '```markdown',
            '## First steps',
            'not this one',
            '```',
            '',
            '## First steps',
            '',
            '~~~~',
            '## Not an end',
            '~~~',
            'still in the fence',
            '~~~~',
            '',
            'Done.',
            '',
            '## License',
        ].join('\n')
        expect(firstStepsSection(readme)).toBe(
            '## First steps\n\n~~~~\n## Not an end\n~~~\nstill in the fence\n~~~~\n\nDone.',
        )
    })

    it('matches the heading regardless of case and closing hashes', () => {
        expect(firstStepsSection('## First Steps ##\nGo.')).toBe('## First Steps ##\nGo.')
    })
})

describe('listStarters', () => {
    const response = (body, { ok = true, status = 200 } = {}) => ({
        ok,
        status,
        json: async () => body,
    })
    const result = (name, description) => ({ package: { name, version: '1.0.0', description } })
    // What `keywords:<keyword>` returns.
    const registry = (byKeyword) =>
        vi.fn(async (url) => {
            const keyword = new URL(url).searchParams.get('text').replace(/^keywords:/, '')
            return response({ objects: byKeyword[keyword] ?? [] })
        })

    it('asks the registry for keywords nera and nera-starter, with a 3 s timeout each', async () => {
        const fetch = registry({})
        const timeout = vi.spyOn(AbortSignal, 'timeout')
        try {
            expect(await listStarters({ fetch })).toEqual([])
            expect(fetch.mock.calls.map(([url]) => url).sort()).toEqual([
                'https://registry.npmjs.org/-/v1/search?text=keywords%3Anera&size=250',
                'https://registry.npmjs.org/-/v1/search?text=keywords%3Anera-starter&size=250',
            ])
            for (const [, init] of fetch.mock.calls) expect(init.signal).toBeInstanceOf(AbortSignal)
            expect(timeout.mock.calls).toEqual([[3000], [3000]])
        } finally {
            timeout.mockRestore()
        }
    })

    it('puts official starters first, then sorts by name, offering only names --starter reads back', async () => {
        const fetch = registry({
            nera: [result('@nera-static/starter-blank', 'Blank'), result('@nera-static/plugin-tags', 'Tags')],
            'nera-starter': [
                result('nera-starter-zebra', 'Zebra'),
                result('@acme/starter-shop', 'A shop'),
                result('@nera-static/starter-blog', 'A blog'),
                result('cool-site', 'Not reachable as a --starter spec'),
            ],
        })
        const starters = await listStarters({ fetch })
        expect(starters).toEqual([
            { name: 'blank', package: '@nera-static/starter-blank', description: 'Blank' },
            { name: 'blog', package: '@nera-static/starter-blog', description: 'A blog' },
            { name: '@acme/starter-shop', package: '@acme/starter-shop', description: 'A shop' },
            { name: 'nera-starter-zebra', package: 'nera-starter-zebra', description: 'Zebra' },
        ])
        for (const { name, package: pkg } of starters) expect(starterSource(name).spec).toBe(pkg)
    })

    const bundled = BUNDLED_STARTERS.map(({ name, package: pkg, description, variants }) => ({
        name,
        package: pkg,
        description,
        ...(variants ? { variants } : {}),
    }))

    it('falls back to the bundled list when fetch throws', async () => {
        const fetch = async () => {
            throw new TypeError('fetch failed')
        }
        expect(await listStarters({ fetch })).toEqual(bundled)
        expect(bundled.map((starter) => starter.package)).toEqual([
            '@nera-static/starter-ansitz',
            '@nera-static/starter-blank',
            '@nera-static/starter-blog',
            '@nera-static/starter-business',
            '@nera-static/starter-portfolio',
            '@nera-static/starter-stack',
            '@nera-static/starter-umwege',
        ])
    })

    it('passes the bundled variants through for official starters only', async () => {
        const fetch = registry({
            nera: [result('@nera-static/starter-business', 'Business'), result('@nera-static/starter-blog', 'A blog')],
            'nera-starter': [result('@acme/nera-starter-business', 'A copy')],
        })
        const starters = await listStarters({ fetch })
        expect(starters).toEqual([
            {
                name: 'blog',
                package: '@nera-static/starter-blog',
                description: 'A blog',
            },
            {
                name: 'business',
                package: '@nera-static/starter-business',
                description: 'Business',
                variants: [
                    { id: 'plain', label: 'Plain' },
                    { id: 'werkbank', label: 'Werkbank' },
                    { id: 'sprechzeit', label: 'Sprechzeit' },
                    { id: 'tresen', label: 'Tresen' },
                ],
            },
            {
                name: '@acme/nera-starter-business',
                package: '@acme/nera-starter-business',
                description: 'A copy',
            },
        ])
        for (const starter of [starters[0], starters[2]]) expect(starter).not.toHaveProperty('variants')
    })

    it('keeps every bundled starter resolvable by its name, sorted by package', () => {
        for (const { name, package: pkg } of BUNDLED_STARTERS) expect(starterSource(name).spec).toBe(pkg)
        const packages = BUNDLED_STARTERS.map((starter) => starter.package)
        expect(packages).toEqual([...packages].sort())
    })

    it('names the blog starters by what they are for', () => {
        const labels = Object.fromEntries(BUNDLED_STARTERS.map(({ name, label }) => [name, label]))
        expect(labels).toMatchObject({
            blog: 'Blog',
            stack: 'Blog for developers',
            ansitz: 'Photo blog',
            umwege: 'Travel blog',
        })
    })

    it('falls back on a non-200 and on bad JSON', async () => {
        expect(await listStarters({ fetch: async () => response({}, { ok: false, status: 503 }) }))
            .toEqual(bundled)
        expect(await listStarters({ fetch: async () => response({ nope: 1 }) })).toEqual(bundled)
        const badJson = async () => ({ ok: true, json: async () => JSON.parse('{') })
        expect(await listStarters({ fetch: badJson })).toEqual(bundled)
    })
})
