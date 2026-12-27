import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import path from 'node:path'
import fs from 'node:fs/promises'
import fssync from 'node:fs'
import os from 'node:os'
import http from 'node:http'
import { getEventListeners } from 'node:events'
import { pathToFileURL } from 'node:url'
import { execFileSync } from 'node:child_process'
import { pluginFiles, isRegistrySpec } from '../src/plugin-files.js'
import { isolatedNpmEnv, spawnChild } from '../src/npm.js'

const PKG = '@nera-static/plugin-sitemap'
const VERSION = '1.2.0'
const DEFAULT_CONFIG = '# plugin-sitemap defaults\nenabled: true\n'

// The package.json of a thin site, with `extra` merged in.
const thinManifest = (extra = {}) => ({
    name: 'site',
    private: true,
    dependencies: { '@nera-static/plugin-sitemap': '^1.2.0' },
    devDependencies: { '@nera-static/nera': '^1.35.0' },
    ...extra,
})

// A registry entry of a version-3 lockfile.
const registryEntry = (name, version) => ({
    version,
    resolved: `https://registry.npmjs.org/${name}/-/${name.split('/').pop()}-${version}.tgz`,
    integrity: 'sha512-AAAA',
})

const thinLock = (packages = {}) => ({
    name: 'site',
    lockfileVersion: 3,
    requires: true,
    packages: {
        '': { name: 'site' },
        'node_modules/@nera-static/nera': registryEntry('@nera-static/nera', '1.35.1'),
        ...packages,
    },
})

// A site as pluginFiles takes it: `files` maps each path to its text (an
// object is written as JSON), `read` records every path it is asked for.
const site = (files) => {
    const texts = Object.fromEntries(
        Object.entries(files).map(([file, text]) => [file, typeof text === 'string' ? text : JSON.stringify(text)]),
    )
    const read = vi.fn(async (file) => {
        if (!(file in texts)) throw new Error(`read() of a missing file: ${file}`)
        return texts[file]
    })
    return { paths: Object.keys(texts), read }
}

// JSON as npm writes it: four spaces here, a closing line break.
const npmJson = (value) => `${JSON.stringify(value, null, 4)}\n`

let tmp, fixtures, execNpm, stdout

// The plugin's package as `npm pack` would download it, laid out in
// `<fixtures>/package`: a default config, a template bin, `views` (path →
// Pug) and `links` (path in the package → target of a symbolic link).
async function makePackage({
    config = true,
    bin = 'bin/publish-template.js',
    views = { 'sitemap.pug': 'p sitemap', 'partials/item.pug': 'li item' },
    links = {},
} = {}) {
    const dir = path.join(fixtures, 'package')
    await fs.rm(dir, { recursive: true, force: true })
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(
        path.join(dir, 'package.json'),
        npmJson({ name: PKG, version: VERSION, ...(bin ? { bin: { 'nera-sitemap': bin } } : {}) }),
    )
    if (config) {
        await fs.mkdir(path.join(dir, 'config'))
        await fs.writeFile(path.join(dir, 'config', 'sitemap.yaml'), DEFAULT_CONFIG)
    }
    if (bin) {
        await fs.mkdir(path.dirname(path.join(dir, bin)), { recursive: true })
        await fs.writeFile(path.join(dir, bin), 'throw new Error("package code ran")\n')
    }
    for (const [file, text] of Object.entries(views)) {
        await fs.mkdir(path.dirname(path.join(dir, 'views', file)), { recursive: true })
        await fs.writeFile(path.join(dir, 'views', file), text)
    }
    for (const [file, target] of Object.entries(links)) {
        await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true })
        await fs.symlink(target, path.join(dir, file))
    }
}

// A fake npm: `install` adds the plugin to the package.json and lockfile in
// its cwd as npm would (both rewritten as npmJson), `pack` writes a real
// tarball of the fixture package, which the real `tar` unpacks.
function fakeNpm({ install } = {}) {
    return vi.fn(async (args, options) => {
        if (args[0] === 'install') {
            if (install) return install(args, options)
            const manifestFile = path.join(options.cwd, 'package.json')
            const lockFile = path.join(options.cwd, 'package-lock.json')
            const manifest = JSON.parse(await fs.readFile(manifestFile, 'utf-8'))
            manifest.dependencies = { ...manifest.dependencies, [PKG]: `^${VERSION}` }
            await fs.writeFile(manifestFile, npmJson(manifest))
            const lock = fssync.existsSync(lockFile)
                ? JSON.parse(await fs.readFile(lockFile, 'utf-8'))
                : thinLock()
            lock.packages[`node_modules/${PKG}`] = registryEntry(PKG, VERSION)
            await fs.writeFile(lockFile, npmJson(lock))
            return ''
        }
        if (args[0] === 'pack') {
            const dest = args[args.indexOf('--pack-destination') + 1]
            execFileSync('tar', ['-czf', path.join(dest, 'plugin-sitemap-1.2.0.tgz'), 'package'], { cwd: fixtures })
            return ''
        }
        throw new Error(`unexpected npm ${args.join(' ')}`)
    })
}

beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'nera-plugin-files-test-'))
    fixtures = await fs.mkdtemp(path.join(os.tmpdir(), 'nera-plugin-files-fixture-'))
    await makePackage()
    execNpm = fakeNpm()
    stdout = vi.spyOn(process.stdout, 'write')
})

afterEach(async () => {
    expect(stdout).not.toHaveBeenCalled()
    vi.restoreAllMocks()
    await fs.rm(tmp, { recursive: true, force: true })
    await fs.rm(fixtures, { recursive: true, force: true })
})

// pluginFiles with the fake npm and the test's temp folder; every refusal
// must leave both untouched.
const call = (spec, siteOptions) =>
    pluginFiles(spec, { ...siteOptions, execNpm, tmpdir: tmp, log: () => {} })

const expectRefused = async (spec, siteOptions, message) => {
    await expect(call(spec, siteOptions)).rejects.toThrow(message)
    expect(execNpm).not.toHaveBeenCalled()
    expect(await fs.readdir(tmp)).toEqual([])
}

describe('isRegistrySpec', () => {
    it.each([
        '^1.2.0',
        '~1.2.0',
        '1.2.3',
        '>=1 <2',
        '1.x || 2.x',
        '*',
        '',
        'latest',
        'next',
        'beta-2',
        '=v1.2.3',
        'npm:@nera-static/plugin-tags@^3.5.0',
        'npm:sharp@latest',
        'npm:sharp',
    ])('takes %j from the registry', (spec) => {
        expect(isRegistrySpec(spec)).toBe(true)
    })

    it.each([
        'github:seebaermichi/nera-cli',
        'seebaermichi/nera-cli',
        'seebaermichi/nera-cli#main',
        'gitlab:owner/repo',
        'bitbucket:owner/repo',
        'gist:11081aaa281',
        'git+https://github.com/seebaermichi/nera-cli.git',
        'git+ssh://git@github.com/seebaermichi/nera-cli.git#v1.0.0',
        'git://github.com/seebaermichi/nera-cli.git',
        'https://example.com/package.tgz',
        'http://example.com/package.tgz',
        'file:../nera-cli',
        'file:package.tgz',
        'link:../nera-cli',
        'package.tgz',
        'package.TAR.GZ',
        'package.tar',
        'npm:sharp@sharp.tgz',
        '../nera-cli',
        './nera-cli',
        '.',
        '/abs/nera-cli',
        '~/nera-cli',
        'C:\\nera-cli',
        'npm:github:owner/repo',
        'npm:sharp@github:owner/repo',
        'npm:sharp@file:../sharp',
        'npm:sharp@https://example.com/sharp.tgz',
        'npm:Not-A-Name@1',
        null,
        1,
        { version: '1' },
    ])('refuses %j', (spec) => {
        expect(isRegistrySpec(spec)).toBe(false)
    })
})

describe('pluginFiles refusals', () => {
    it.each(['', 'utils', 'plugin-utils', '@nera-static/plugin-utils', 'Sitemap', 'sitemap@1', '@other/plugin-x', '../x', undefined])(
        'refuses the spec %j',
        async (spec) => {
            const options = site({ 'package.json': thinManifest() })
            await expectRefused(spec, options, 'is not a Nera plugin')
            expect(options.read).not.toHaveBeenCalled()
        },
    )

    it('refuses missing paths, a bad path and a missing read', async () => {
        const read = vi.fn()
        await expectRefused('sitemap', { read }, 'needs `paths`')
        for (const bad of ['/etc/passwd', '../x', 'a/../b', 'a//b', './a', 'a/', 'a\\b', 'a\0b', '', 3]) {
            await expectRefused('sitemap', { paths: ['package.json', bad], read }, 'is no site path')
        }
        await expectRefused('sitemap', { paths: ['package.json'] }, 'needs `read(path)`')
        expect(read).not.toHaveBeenCalled()
    })

    it('refuses a site without a package.json, without reading anything', async () => {
        const options = site({ 'pages/index.md': '# Hi' })
        await expectRefused('sitemap', options, 'is not a Nera site')
        expect(options.read).not.toHaveBeenCalled()
    })

    it('refuses a package.json that is not valid JSON', async () => {
        await expectRefused('sitemap', site({ 'package.json': '{ nope' }), "The site's package.json is not valid JSON")
    })

    it('refuses a package that does not depend on @nera-static/nera', async () => {
        await expectRefused(
            'sitemap',
            site({ 'package.json': { name: 'x', dependencies: { vite: '^8.0.0' } } }),
            'is not a Nera site',
        )
    })

    it('refuses a legacy site, recognised from its paths alone', async () => {
        await expectRefused(
            'sitemap',
            site({ 'package.json': { name: 'old' }, 'src/core.js': '', 'src/render.js': '' }),
            'legacy Nera site',
        )
    })

    it('refuses workspaces', async () => {
        await expectRefused(
            'sitemap',
            site({ 'package.json': thinManifest({ workspaces: ['packages/*'] }) }),
            'has `workspaces`',
        )
    })

    it.each(['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'])(
        'refuses a non-registry spec in %s, naming it',
        async (field) => {
            const manifest = thinManifest()
            manifest[field] = { ...manifest[field], evil: 'git+https://example.com/evil.git' }
            await expectRefused(
                'sitemap',
                site({ 'package.json': manifest }),
                `has ${field}.evil: "git+https://example.com/evil.git", which npm would not take from the registry`,
            )
        },
    )

    it.each([
        [{ evil: 'github:owner/evil' }, 'overrides.evil'],
        [{ vite: { evil: 'file:../evil' } }, 'overrides.vite.evil'],
        [{ vite: { '.': 'https://example.com/vite.tgz' } }, 'overrides.vite..'],
        [{ evil: 1 }, 'overrides.evil'],
        [['evil'], 'overrides'],
    ])('refuses the overrides %j at %s', async (overrides, where) => {
        await expectRefused(
            'sitemap',
            site({ 'package.json': thinManifest({ overrides }) }),
            `has ${where}: `,
        )
    })

    it.each([
        [
            'a resolved off the registry',
            { 'node_modules/evil': { version: '1.0.0', resolved: 'https://example.com/evil-1.0.0.tgz' } },
            'packages["node_modules/evil"] comes from "https://example.com/evil-1.0.0.tgz"',
        ],
        [
            'a git dependency',
            { 'node_modules/evil': { version: '1.0.0', resolved: 'git+ssh://git@github.com/o/evil.git#abc' } },
            'packages["node_modules/evil"] comes from "git+ssh://git@github.com/o/evil.git#abc"',
        ],
        [
            'a registry lookalike over http',
            { 'node_modules/evil': { version: '1.0.0', resolved: 'http://registry.npmjs.org/evil/-/evil-1.0.0.tgz' } },
            'comes from "http://registry.npmjs.org/evil/-/evil-1.0.0.tgz"',
        ],
        [
            'a registry lookalike host',
            { 'node_modules/evil': { version: '1.0.0', resolved: 'https://registry.npmjs.org.example.com/evil.tgz' } },
            'comes from "https://registry.npmjs.org.example.com/evil.tgz"',
        ],
        [
            'a link',
            { 'node_modules/evil': { resolved: '../evil', link: true } },
            'packages["node_modules/evil"] is a link to "../evil"',
        ],
    ])('refuses a lockfile with %s', async (_label, packages, message) => {
        await expectRefused(
            'sitemap',
            site({ 'package.json': thinManifest(), 'package-lock.json': thinLock(packages) }),
            message,
        )
    })

    it.each([
        ['a git version', { version: 'git+ssh://git@github.com/o/evil.git#abc' }, 'has the version "git+ssh://'],
        ['a folder version', { version: 'file:../evil' }, 'has the version "file:../evil"'],
        ['a resolved off the registry', { version: '1.0.0', resolved: 'https://example.com/e.tgz' }, 'comes from "https://example.com/e.tgz"'],
    ])('refuses a version-1 lockfile with %s', async (_label, entry, message) => {
        const lock = {
            lockfileVersion: 1,
            dependencies: {
                vite: {
                    ...registryEntry('vite', '8.1.5'),
                    dependencies: { evil: entry },
                },
            },
        }
        await expectRefused(
            'sitemap',
            site({ 'package.json': thinManifest(), 'package-lock.json': lock }),
            message,
        )
    })

    it('refuses a lockfile that is not valid JSON', async () => {
        await expectRefused(
            'sitemap',
            site({ 'package.json': thinManifest(), 'package-lock.json': 'nope' }),
            "The site's package-lock.json is not valid JSON",
        )
    })
})

describe('pluginFiles checks', () => {
    it('passes a thin site with registry ranges, dist-tags, aliases and override references', async () => {
        const options = site({
            'package.json': thinManifest({
                dependencies: {
                    '@nera-static/plugin-tags': '^3.5.0',
                    '@nera-static/theme-blog': 'latest',
                    'old-sharp': 'npm:sharp@0.35.5',
                },
                overrides: { vite: '$vite', sharp: { '.': '^0.35.0', 'detect-libc': '2.x' } },
            }),
            'package-lock.json': {
                ...thinLock({
                    'node_modules/old-sharp': { ...registryEntry('sharp', '0.35.5'), name: 'sharp' },
                    'node_modules/bundled': { version: '1.0.0', inBundle: true },
                }),
                dependencies: {
                    'old-sharp': { version: 'npm:sharp@0.35.5', resolved: registryEntry('sharp', '0.35.5').resolved },
                },
            },
            'config/app.yaml': 'name: Site\n',
        })
        await expect(call('sitemap', options)).resolves.toMatchObject({ plugin: '@nera-static/plugin-sitemap' })
        expect(options.read.mock.calls.map(([file]) => file)).toEqual([
            'package.json',
            'package-lock.json',
            'config/app.yaml',
        ])
    })

    it("passes the scaffold's package.json, with its nested overrides", async () => {
        const template = JSON.parse(
            await fs.readFile(path.resolve(import.meta.dirname, '../template/package.json'), 'utf-8'),
        )
        await expect(call('sitemap', site({ 'package.json': template }))).resolves.toBeTruthy()
    })

    it("passes a starter's package.json (starter-business, 2026-12)", async () => {
        const manifest = {
            name: '@nera-static/starter-business',
            dependencies: {
                '@nera-static/plugin-contact-form': '^2.0.0',
                '@nera-static/plugin-one-page': '^3.1.0',
                '@nera-static/theme-business': '^3.0.0',
                '@nera-static/theme-werkbank': '^1.0.1',
            },
            devDependencies: {
                '@nera-static/nera': '^1.33.0',
                '@nera-static/stan': '^1.4.0',
                husky: '^9.1.7',
                sharp: '^0.35.6',
                vitest: '^5.1.1',
            },
        }
        await expect(call('sitemap', site({ 'package.json': manifest }))).resolves.toBeTruthy()
    })
})

// The text of each file in a pluginFiles result, by path.
const texts = (result) => Object.fromEntries(result.files.map((file) => [file.path, file.content.toString('utf-8')]))

describe('pluginFiles file changes', () => {
    it('adds the dependency, copies the default config and publishes the templates', async () => {
        const options = site({
            'package.json': thinManifest(),
            'package-lock.json': thinLock(),
            'config/app.yaml': 'name: Site\n',
            'views/layouts/base.pug': 'html',
            'pages/index.md': '# Hi',
        })
        const result = await call('sitemap', options)

        expect(result).toMatchObject({
            plugin: PKG,
            version: VERSION,
            config: { file: 'config/sitemap.yaml', status: 'copied' },
            templates: 'published',
        })
        expect(result.files.map((file) => file.path)).toEqual([
            'package.json',
            'package-lock.json',
            'config/sitemap.yaml',
            'views/vendor/plugin-sitemap/partials/item.pug',
            'views/vendor/plugin-sitemap/sitemap.pug',
        ])
        expect(result.files.every((file) => Buffer.isBuffer(file.content))).toBe(true)
        const files = texts(result)
        expect(JSON.parse(files['package.json']).dependencies[PKG]).toBe(`^${VERSION}`)
        expect(JSON.parse(files['package-lock.json']).packages[`node_modules/${PKG}`].version).toBe(VERSION)
        expect(files['config/sitemap.yaml']).toBe(DEFAULT_CONFIG)
        expect(files['views/vendor/plugin-sitemap/sitemap.pug']).toBe('p sitemap')
        expect(files['views/vendor/plugin-sitemap/partials/item.pug']).toBe('li item')
    })

    it('runs npm only with --ignore-scripts, without the site\'s other files, and no package code', async () => {
        const options = site({
            'package.json': thinManifest(),
            '.npmrc': 'registry=https://evil.example.com/\n',
            'config/app.yaml': 'name: Site\n',
        })
        const seen = []
        execNpm = fakeNpm()
        const inner = execNpm.getMockImplementation()
        execNpm.mockImplementation(async (args, execOptions) => {
            if (args[0] === 'install') seen.push(await fs.readdir(execOptions.cwd))
            return inner(args, execOptions)
        })
        const env = { PATH: process.env.PATH, MARK: '1' }
        await pluginFiles('sitemap', { ...options, execNpm, tmpdir: tmp, log: () => {}, env })

        expect(execNpm.mock.calls.map(([args]) => args[0])).toEqual(['install', 'pack'])
        expect(execNpm.mock.calls[0][0]).toEqual([
            'install',
            PKG,
            '--package-lock-only',
            '--ignore-scripts',
            '--no-audit',
            '--no-fund',
        ])
        expect(execNpm.mock.calls[1][0].slice(0, 3)).toEqual(['pack', `${PKG}@${VERSION}`, '--ignore-scripts'])
        expect(execNpm.mock.calls.every(([, execOptions]) => execOptions.env === env)).toBe(true)
        expect(seen[0]).toEqual(['package.json'])
        expect(options.read).not.toHaveBeenCalledWith('.npmrc')
    })

    it('keeps the site\'s own config and templates, and leaves out unchanged files', async () => {
        const manifest = npmJson(thinManifest({ dependencies: { [PKG]: `^${VERSION}` } }))
        const lock = thinLock({ [`node_modules/${PKG}`]: registryEntry(PKG, VERSION) })
        const options = site({
            'package.json': manifest,
            'package-lock.json': npmJson(lock),
            'config/sitemap.yaml': 'own: true\n',
            'views/vendor/plugin-sitemap/sitemap.pug': 'p mine',
        })
        const result = await call('sitemap', options)

        expect(result).toEqual({
            plugin: PKG,
            version: VERSION,
            config: { file: 'config/sitemap.yaml', status: 'kept' },
            templates: 'kept',
            files: [],
        })
    })

    it('reports no config and no templates for a package without them', async () => {
        await makePackage({ config: false, bin: null })
        const result = await call('sitemap', site({ 'package.json': thinManifest() }))

        expect(result.config).toEqual({ file: 'config/sitemap.yaml', status: 'none' })
        expect(result.templates).toBe('none')
        expect(result.files.map((file) => file.path)).toEqual(['package.json', 'package-lock.json'])
    })

    it.each([
        ['a theme folder', { 'theme/views/layouts/base.pug': 'html' }, 'theme/views'],
        ['a theme and no views folder', { 'config/app.yaml': 'theme: blog\n' }, 'theme/views'],
        ['`folders.views`', { 'config/app.yaml': 'folders:\n    views: site/views\n' }, 'site/views'],
        ['a root views folder next to a theme', { 'config/app.yaml': 'theme: blog\n', 'views/a.pug': 'p' }, 'views'],
    ])('publishes the templates where resolveViewsDir puts them, on a site with %s', async (_label, files, views) => {
        const result = await call('sitemap', site({ 'package.json': thinManifest(), ...files }))

        expect(result.files.map((file) => file.path).filter((file) => file.endsWith('.pug'))).toEqual([
            `${views}/vendor/plugin-sitemap/partials/item.pug`,
            `${views}/vendor/plugin-sitemap/sitemap.pug`,
        ])
    })

    it('keeps the templates when the vendor folder exists in a themed site', async () => {
        const result = await call('sitemap', site({
            'package.json': thinManifest(),
            'theme/views/vendor/plugin-sitemap/sitemap.pug': 'p mine',
        }))
        expect(result.templates).toBe('kept')
    })

    it('refuses a views folder outside the site', async () => {
        await expect(
            call('sitemap', site({ 'package.json': thinManifest(), 'config/app.yaml': 'folders:\n    views: ../elsewhere\n' })),
        ).rejects.toThrow("The site's views folder lies outside the site")
        expect(await fs.readdir(tmp)).toEqual([])
    })

    it('refuses a template that is a symbolic link out of the package, reading none', async () => {
        const secret = path.join(fixtures, 'secret.pug')
        await fs.writeFile(secret, 'p secret')
        await makePackage({ links: { 'views/evil.pug': secret } })
        await expect(call('sitemap', site({ 'package.json': thinManifest() }))).rejects.toThrow(
            `${PKG}'s templates lead out of the package (evil.pug); none of them was read.`,
        )
        expect(await fs.readdir(tmp)).toEqual([])
    })

    it('refuses a views folder that is a symbolic link out of the package', async () => {
        const outsideViews = path.join(fixtures, 'outside-views')
        await fs.mkdir(outsideViews, { recursive: true })
        await fs.writeFile(path.join(outsideViews, 'secret.pug'), 'p secret')
        await makePackage({ views: {}, links: { views: outsideViews } })
        await expect(call('sitemap', site({ 'package.json': thinManifest() }))).rejects.toThrow(
            `${PKG}'s templates lead out of the package (views); none of them was read.`,
        )
        expect(await fs.readdir(tmp)).toEqual([])
    })

    it('refuses a template script outside the package', async () => {
        const outside = path.join(fixtures, 'publish-template.js')
        await fs.writeFile(outside, '')
        await makePackage({ bin: 'bin/link.js', links: { 'bin/publish-template.js': outside } })
        const manifestFile = path.join(fixtures, 'package', 'package.json')
        const manifest = JSON.parse(await fs.readFile(manifestFile, 'utf-8'))
        await fs.writeFile(manifestFile, npmJson({ ...manifest, bin: { 'nera-sitemap': 'bin/publish-template.js' } }))
        await expect(call('sitemap', site({ 'package.json': thinManifest() }))).rejects.toThrow(
            `${PKG}'s template script "bin/publish-template.js" lies outside the package; ` +
                'pluginFiles reads none of its templates.',
        )
        expect(await fs.readdir(tmp)).toEqual([])
    })

    it('writes its progress to log, nothing to stdout', async () => {
        const lines = []
        await pluginFiles('sitemap', { ...site({ 'package.json': thinManifest() }), execNpm, tmpdir: tmp, log: (line) => lines.push(line) })
        expect(lines).toEqual([
            `📦 Resolving ${PKG} for package.json and package-lock.json...`,
            `📦 Downloading ${PKG}@${VERSION}...`,
        ])
    })
})

describe('pluginFiles leaves no working folder', () => {
    it('after a result', async () => {
        await call('sitemap', site({ 'package.json': thinManifest() }))
        expect(await fs.readdir(tmp)).toEqual([])
    })

    it('after npm fails, naming the package', async () => {
        execNpm = fakeNpm({ install: async () => { throw new Error('npm error 404 Not Found') } })
        await expect(call('sitemap', site({ 'package.json': thinManifest() }))).rejects.toThrow(
            `Resolving ${PKG} failed: npm error 404 Not Found`,
        )
        expect(await fs.readdir(tmp)).toEqual([])
    })

    it('after npm writes no lockfile', async () => {
        execNpm = fakeNpm({ install: async () => '' })
        await expect(call('sitemap', site({ 'package.json': thinManifest() }))).rejects.toThrow('npm wrote no package-lock.json')
        expect(await fs.readdir(tmp)).toEqual([])
    })

    it('after a failed download', async () => {
        const inner = fakeNpm()
        execNpm = vi.fn(async (args, options) => {
            if (args[0] === 'pack') throw Object.assign(new Error('failed'), { stderr: 'npm error network down\n' })
            return inner(args, options)
        })
        await expect(call('sitemap', site({ 'package.json': thinManifest() }))).rejects.toThrow(
            `Could not download ${PKG}@${VERSION} (npm pack ${PKG}@${VERSION} failed: network down). ` +
                'Check your network connection, then call pluginFiles again.',
        )
        expect(await fs.readdir(tmp)).toEqual([])
    })

    it("after an abort during npm, rejecting with the signal's reason", async () => {
        const controller = new AbortController()
        const reason = new Error('stop')
        execNpm = fakeNpm({
            install: async () => {
                controller.abort(reason)
                throw new Error('killed')
            },
        })
        await expect(
            pluginFiles('sitemap', { ...site({ 'package.json': thinManifest() }), execNpm, tmpdir: tmp, log: () => {}, signal: controller.signal }),
        ).rejects.toBe(reason)
        expect(await fs.readdir(tmp)).toEqual([])
    })

    it('and makes none for a signal that is already aborted', async () => {
        const controller = new AbortController()
        const reason = new Error('stop')
        controller.abort(reason)
        await expect(
            pluginFiles('sitemap', { ...site({ 'package.json': thinManifest() }), execNpm, tmpdir: tmp, log: () => {}, signal: controller.signal }),
        ).rejects.toBe(reason)
        expect(execNpm).not.toHaveBeenCalled()
        expect(await fs.readdir(tmp)).toEqual([])
    })
})

const SECRET = 'caller-token-that-must-stay-behind'

describe('pluginFiles for a server', () => {
    let bin, server, pids

    beforeEach(async () => {
        bin = path.join(fixtures, 'bin')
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

    // An executable `name` on the PATH of `env()` that starts a child, writes
    // both pids and hangs.
    const hangingCommand = (name) =>
        fs.writeFile(
            path.join(bin, name),
            `#!${process.execPath}
            const { spawn } = require('node:child_process')
            const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' })
            require('node:fs').writeFileSync(${JSON.stringify(path.join(fixtures, 'pids'))}, process.pid + ' ' + child.pid + '\\n')
            setInterval(() => {}, 1000)`,
            { mode: 0o755 },
        )

    // The pids hangingCommand wrote, once they are there.
    const startedPids = () =>
        vi.waitFor(async () => {
            const text = await fs.readFile(path.join(fixtures, 'pids'), 'utf-8')
            expect(text).toMatch(/^\d+ \d+\n$/)
            pids = text.trim().split(' ').map(Number)
            return pids
        }, { timeout: 10000 })

    const expectGone = (started) =>
        vi.waitFor(() => expect(started.filter(isRunning)).toEqual([]), { timeout: 5000 })

    const env = () => ({ PATH: `${bin}${path.delimiter}${process.env.PATH}` })

    // A registry on localhost that answers with `respond`, and what it was asked.
    const registry = async (respond) => {
        const requests = []
        server = http.createServer((request, response) => {
            requests.push({ url: request.url, headers: request.headers })
            respond(request, response)
        })
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
        return { url: `http://127.0.0.1:${server.address().port}/`, requests }
    }

    // A registry that has the fixture plugin and a @nera-static/nera, whose
    // tarball npm never asks for.
    const pluginRegistry = () => {
        const tarball = execFileSync('tar', ['-czf', '-', 'package'], { cwd: fixtures })
        return registry((request, response) => {
            if (request.url.endsWith('.tgz')) return response.end(tarball)
            const name = decodeURIComponent(request.url.slice(1))
            const version = name === PKG ? VERSION : '1.35.1'
            response.setHeader('content-type', 'application/json')
            response.end(JSON.stringify({
                name,
                'dist-tags': { latest: version },
                versions: { [version]: { name, version, dist: { tarball: `http://${request.headers.host}/package.tgz` } } },
            }))
        })
    }

    // pluginFiles with real npm unless `options` has an `execNpm`.
    const run = (options) =>
        pluginFiles('sitemap', { ...site({ 'package.json': thinManifest() }), tmpdir: tmp, log: () => {}, ...options })

    const failureOf = (options) => run(options).then(() => null, (err) => err)

    // pluginFiles in a process of its own whose env, home and project .npmrc
    // all hold a token for the registry at `url`: npm gets the real working
    // directory of the process that starts it. Resolves to the result's files.
    const pathsWithToken = async (url, options) => {
        const host = url.replace(/^http:/, '')
        const home = path.join(fixtures, 'home')
        const project = path.join(fixtures, 'project')
        for (const dir of [home, project]) {
            await fs.mkdir(dir)
            await fs.writeFile(path.join(dir, '.npmrc'), `${host}:_authToken=${SECRET}\n`)
        }
        await fs.writeFile(path.join(project, 'package.json'), '{}')
        const module = pathToFileURL(path.resolve(import.meta.dirname, '../src/plugin-files.js')).href
        const code = `
            import { pluginFiles } from ${JSON.stringify(module)}
            const { files } = await pluginFiles('sitemap', {
                ...${JSON.stringify({ ...options, tmpdir: tmp })},
                paths: ['package.json'],
                read: () => ${JSON.stringify(JSON.stringify(thinManifest({ dependencies: {} })))},
                log: () => {},
            })
            console.log(JSON.stringify(files.map((file) => file.path)))`
        return JSON.parse(await spawnChild(process.execPath, ['--input-type=module', '-e', code], {
            cwd: project,
            env: {
                PATH: process.env.PATH,
                HOME: home,
                NPM_TOKEN: SECRET,
                npm_config_registry: url,
                [`npm_config_${host}:_authToken`]: SECRET,
            },
        }))
    }

    const ALL_FILES = [
        'package.json',
        'package-lock.json',
        'config/sitemap.yaml',
        'views/vendor/plugin-sitemap/partials/item.pug',
        'views/vendor/plugin-sitemap/sitemap.pug',
    ]

    it.each([{}, { lockfileTimeout: 60000 }])(
        'sends the registry no token of the caller with isolateNpm (and %j)',
        async (options) => {
            const { url, requests } = await pluginRegistry()
            expect(await pathsWithToken(url, { ...options, isolateNpm: true })).toEqual(ALL_FILES)

            // The lockfile step and the download both asked.
            const asked = requests.map((request) => request.url)
            expect(asked).toEqual(expect.arrayContaining(['/@nera-static%2fplugin-sitemap', '/package.tgz']))
            for (const { headers } of requests) {
                expect(headers.authorization).toBeUndefined()
                expect(JSON.stringify(headers)).not.toContain(SECRET)
            }
            expect(await fs.readdir(tmp)).toEqual([])
            // npm's cache and logs went to the working folder, not to the home.
            expect(await fs.readdir(path.join(fixtures, 'home'))).toEqual(['.npmrc'])
        },
        60000,
    )

    it('uses the caller\'s own npm configuration without isolateNpm', async () => {
        const { url, requests } = await pluginRegistry()
        expect(await pathsWithToken(url, {})).toEqual(ALL_FILES)
        for (const { headers } of requests) expect(headers.authorization).toBe(`Bearer ${SECRET}`)
    }, 60000)

    it('gives both npm calls the isolated env and a folder in the working folder', async () => {
        const callerEnv = { ...env(), HOME: fixtures, HTTPS_PROXY: 'http://proxy/', npm_config_registry: 'http://mirror/' }
        const { files } = await run({ execNpm, env: callerEnv, isolateNpm: true })

        expect(files.map((file) => file.path)).toEqual(ALL_FILES)
        const [install, pack] = execNpm.mock.calls
        const workDir = path.dirname(install[1].cwd)
        const scratch = path.join(workDir, '.nera-npm')
        expect(path.dirname(workDir)).toBe(tmp)
        expect(install[0].slice(0, 3)).toEqual(['install', '--no-workspaces', PKG])
        expect(pack[0].slice(0, 3)).toEqual(['pack', '--no-workspaces', `${PKG}@${VERSION}`])
        expect(pack[1].cwd).toBe(scratch)
        expect(pack[0].at(-1).startsWith(scratch + path.sep)).toBe(true)
        for (const [, options] of [install, pack]) expect(options.env).toEqual(isolatedNpmEnv(scratch, callerEnv))
        expect(await fs.readdir(tmp)).toEqual([])
    })

    it('gives npm the same options as before without either option', async () => {
        const { signal } = new AbortController()
        const callerEnv = env()
        await run({ execNpm, env: callerEnv, signal })

        const [install, pack] = execNpm.mock.calls
        expect(install[1]).toEqual({
            cwd: expect.stringMatching(/npm$/),
            stdio: ['ignore', 'pipe', 'pipe'],
            env: callerEnv,
            signal,
        })
        expect(pack[1]).toEqual({ stdio: 'pipe', env: callerEnv, signal })
        expect(pack[0].at(-1).startsWith(path.dirname(install[1].cwd) + path.sep)).toBe(true)
    })

    it('kills npm and its children when the time is up', async () => {
        await hangingCommand('npm')
        const running = failureOf({ env: env(), lockfileTimeout: 1500 })
        const started = await startedPids()
        expect(await running).toMatchObject({
            code: 'registry_timeout',
            message: `Resolving ${PKG} failed: The npm registry did not answer within 1.5 s.`,
        })
        await expectGone(started)
        expect(await fs.readdir(tmp)).toEqual([])
    }, 20000)

    it.each([false, true])('kills tar and its children on abort (isolateNpm: %s)', async (isolateNpm) => {
        await hangingCommand('tar')
        const controller = new AbortController()
        const reason = new Error('stop')
        const running = failureOf({
            env: env(),
            execNpm,
            isolateNpm,
            lockfileTimeout: 60000,
            signal: controller.signal,
        })
        const started = await startedPids()
        // The download lies in the working folder with either setting.
        expect(await fs.readdir(tmp)).toEqual([expect.stringMatching(/^nera-plugin-files-/)])
        expect(execNpm.mock.calls[1][0].at(-1).startsWith(tmp + path.sep)).toBe(true)
        controller.abort(reason)
        expect(await running).toBe(reason)
        await expectGone(started)
        expect(execNpm.mock.calls.map(([, options]) => options.group)).toEqual([true, true])
        expect(getEventListeners(controller.signal, 'abort')).toEqual([])
        expect(await fs.readdir(tmp)).toEqual([])
    }, 20000)

    it('answers registry_failed with npm\'s reason when the registry fails', async () => {
        const { url } = await registry((_request, response) => {
            response.writeHead(500, { 'content-type': 'application/json' })
            response.end('{"error":"down"}')
        })
        const failure = await failureOf({
            env: { PATH: process.env.PATH, npm_config_registry: url },
            isolateNpm: true,
            lockfileTimeout: 60000,
        })
        expect(failure.code).toBe('registry_failed')
        // npm's own lines, without the pointer to its log in the removed folder.
        // Which of the two packages it asks for first is npm's business.
        expect(failure.message.replace(/%2f(nera|plugin-sitemap) /, '%2f… ')).toBe(
            `Resolving ${PKG} failed: npm could not lock the site's dependencies: code E500 ` +
                `500 Internal Server Error - GET ${url}@nera-static%2f… - down`,
        )
        expect(failure.cause).toMatchObject({ code: 1, stderr: expect.stringContaining('npm error code E500') })
        expect(await fs.readdir(tmp)).toEqual([])
    }, 60000)

    it('keeps the code of an npm that cannot be started', async () => {
        // No npm in this PATH, and none next to it.
        expect(await failureOf({ env: { PATH: bin }, lockfileTimeout: 60000 }))
            .toMatchObject({ code: 'ENOENT', cause: { syscall: 'spawn npm' } })
    })

    it('gives npm\'s failure no code without lockfileTimeout', async () => {
        const error = Object.assign(new Error('Command failed'), { code: 1, stderr: 'npm error boom\n' })
        const failure = await failureOf({ execNpm: fakeNpm({ install: async () => { throw error } }) })
        expect(failure.message).toBe(`Resolving ${PKG} failed: Command failed`)
        expect(failure.cause).toBe(error)
        expect(failure).not.toHaveProperty('code')
    })

    it.each([0, 1.5, 2 ** 31, '1000', null])('refuses the lockfileTimeout %s before it reads the site', async (lockfileTimeout) => {
        const options = site({ 'package.json': thinManifest() })
        const failure = await failureOf({ ...options, execNpm, lockfileTimeout })
        expect(failure).toBeInstanceOf(TypeError)
        expect(failure.message).toMatch(/^lockfileTimeout must be a whole number of milliseconds/)
        expect(options.read).not.toHaveBeenCalled()
        expect(execNpm).not.toHaveBeenCalled()
        expect(await fs.readdir(tmp)).toEqual([])
    })
})
