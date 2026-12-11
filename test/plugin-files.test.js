import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import path from 'node:path'
import fs from 'node:fs/promises'
import os from 'node:os'
import { pluginFiles, isRegistrySpec } from '../src/plugin-files.js'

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

let tmp, execNpm

beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'nera-plugin-files-test-'))
    execNpm = vi.fn(async () => '')
})

afterEach(async () => {
    vi.restoreAllMocks()
    await fs.rm(tmp, { recursive: true, force: true })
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
        expect(options.read.mock.calls.map(([file]) => file)).toEqual(['package.json', 'package-lock.json'])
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
