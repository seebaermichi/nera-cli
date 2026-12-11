import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import path from 'node:path'
import fs from 'node:fs/promises'
import fssync from 'node:fs'
import os from 'node:os'
import { execFileSync } from 'node:child_process'
import { pluginFiles, isRegistrySpec } from '../src/plugin-files.js'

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
