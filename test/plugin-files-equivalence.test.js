import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import path from 'node:path'
import fs from 'node:fs/promises'
import fssync from 'node:fs'
import os from 'node:os'
import { execFileSync } from 'node:child_process'
import { addPlugin, pluginFiles } from '@nera-static/nera'

// pluginFiles must change a site exactly as `nera add` does. Both run over
// the same site and the same fixture plugin: addPlugin installs it (a fake
// npm that copies the package into node_modules) and runs its real
// `publish-template.js` bin, which publishes through this repo's
// @nera-static/plugin-utils; pluginFiles gets the same package as a tarball
// (a fake `npm pack`) and never runs it. Apart from the lockfile, which a
// fake npm writes without meaning, the two sites must hold the same files.

const PACKAGE_ROOT = path.resolve(import.meta.dirname, '..')
const PLUGIN_UTILS = path.join(PACKAGE_ROOT, 'node_modules', '@nera-static', 'plugin-utils')
const VERSION = '1.0.0'
const REGISTRY = 'https://registry.npmjs.org/'

// The template bin every plugin ships (nera-plugin-tags' bin, renamed).
const templateBin = (name) => `#!/usr/bin/env node

import path from 'node:path'
import { publishAllTemplates } from '@nera-static/plugin-utils'

const published = publishAllTemplates({
    pluginName: 'plugin-${name}',
    sourceDir: path.resolve(import.meta.dirname, '../views/'),
    force: process.argv.includes('--force'),
})

process.exit(published ? 0 : 1)
`

// The two fixture plugins: alpha with a default config, a template bin and
// views (nested, plus a file that is no template), beta with a default
// config only.
const PLUGINS = {
    alpha: {
        'package.json': JSON.stringify({
            name: '@nera-static/plugin-alpha',
            version: VERSION,
            type: 'module',
            bin: { 'nera-alpha': 'bin/publish-template.js' },
        }),
        'config/alpha.yaml': '# plugin-alpha defaults\nlimit: 5\n',
        'bin/publish-template.js': templateBin('alpha'),
        'views/alpha.pug': 'ul.alpha\n    include partials/item\n',
        'views/partials/item.pug': 'li.alpha__item item\n',
        'views/README.txt': 'not a template\n',
    },
    beta: {
        'package.json': JSON.stringify({ name: '@nera-static/plugin-beta', version: VERSION, type: 'module' }),
        'config/beta.yaml': '# plugin-beta defaults\nenabled: true\n',
        'index.js': 'export function getAppData({ app }) { return app }\n',
    },
}

// The sites both functions start from: a plain site (templates go to
// `views/`) and a themed one (`theme/views/`), each with an existing file
// that neither may touch.
const SITES = {
    plain: {
        'config/app.yaml': 'name: Site\nlang: en\n',
        'pages/index.md': '---\nlayout: pages/default.pug\n---\n# Hi\n',
        'views/pages/default.pug': 'p= content\n',
    },
    themed: {
        'config/app.yaml': 'name: Site\nlang: en\n',
        'pages/index.md': '---\nlayout: pages/default.pug\n---\n# Hi\n',
        'theme/views/pages/default.pug': 'p= content\n',
    },
}

const MANIFEST = { name: 'site', private: true, devDependencies: { '@nera-static/nera': '^1.35.0' } }

// JSON as npm writes it.
const npmJson = (value) => `${JSON.stringify(value, null, 2)}\n`

let tmp, fixtures, stdout

async function writeTree(dir, files) {
    for (const [file, text] of Object.entries(files)) {
        await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true })
        await fs.writeFile(path.join(dir, file), text)
    }
}

// Every file of `dir` but node_modules and the lockfile, path → text.
async function snapshot(dir) {
    const entries = await fs.readdir(dir, { recursive: true, withFileTypes: true })
    const files = {}
    for (const entry of entries) {
        if (!entry.isFile()) continue
        const file = path.relative(dir, path.join(entry.parentPath, entry.name)).split(path.sep).join('/')
        if (file.startsWith('node_modules/') || file === 'package-lock.json') continue
        files[file] = await fs.readFile(path.join(dir, file), 'utf-8')
    }
    return files
}

// One fake npm for both sides. `install <pkg>` adds the caret range to
// package.json and a registry entry to the lockfile in its cwd, as npm
// does, and with `node_modules` also lays the package there (addPlugin's
// real install); `pack <pkg>@<version>` writes the package's tarball.
function fakeNpm({ node_modules }) {
    return vi.fn(async (args, { cwd }) => {
        const [command, spec] = args
        const name = spec.replace(/^@nera-static\/plugin-/, '').replace(/@.*$/, '')
        const pkg = `@nera-static/plugin-${name}`
        if (command === 'install') {
            const manifestFile = path.join(cwd, 'package.json')
            const lockFile = path.join(cwd, 'package-lock.json')
            const manifest = JSON.parse(await fs.readFile(manifestFile, 'utf-8'))
            manifest.dependencies = { ...manifest.dependencies, [pkg]: `^${VERSION}` }
            await fs.writeFile(manifestFile, npmJson(manifest))
            const lock = fssync.existsSync(lockFile)
                ? JSON.parse(await fs.readFile(lockFile, 'utf-8'))
                : { name: 'site', lockfileVersion: 3, requires: true, packages: { '': { name: 'site' } } }
            lock.packages[`node_modules/${pkg}`] = {
                version: VERSION,
                resolved: `${REGISTRY}${pkg}/-/plugin-${name}-${VERSION}.tgz`,
                integrity: 'sha512-AAAA',
            }
            await fs.writeFile(lockFile, npmJson(lock))
            if (node_modules) await fs.cp(path.join(fixtures, name, 'package'), path.join(cwd, 'node_modules', pkg), { recursive: true })
            return ''
        }
        if (command === 'pack') {
            const dest = args[args.indexOf('--pack-destination') + 1]
            execFileSync('tar', ['-czf', path.join(dest, `plugin-${name}-${VERSION}.tgz`), 'package'], {
                cwd: path.join(fixtures, name),
                stdio: 'ignore',
            })
            return ''
        }
        throw new Error(`unexpected npm ${args.join(' ')}`)
    })
}

beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'nera-plugin-files-eq-'))
    fixtures = path.join(tmp, 'fixtures')
    for (const [name, files] of Object.entries(PLUGINS)) {
        await writeTree(path.join(fixtures, name, 'package'), files)
    }
    stdout = vi.spyOn(process.stdout, 'write')
})

afterEach(async () => {
    expect(stdout).not.toHaveBeenCalled()
    vi.restoreAllMocks()
    await fs.rm(tmp, { recursive: true, force: true })
})

describe('pluginFiles and nera add', () => {
    it.each([
        ['alpha', 'plain', 'views/vendor/plugin-alpha'],
        ['alpha', 'themed', 'theme/views/vendor/plugin-alpha'],
        ['beta', 'plain', null],
        ['beta', 'themed', null],
    ])('leave a site with the same files for plugin-%s on a %s site', async (name, layout, vendor) => {
        const original = path.join(tmp, 'original')
        await writeTree(original, { ...SITES[layout], 'package.json': npmJson(MANIFEST) })
        const added = path.join(tmp, 'added')
        const applied = path.join(tmp, 'applied')
        await fs.cp(original, added, { recursive: true })
        await fs.cp(original, applied, { recursive: true })

        // nera add: the fake install, then the real bin through this repo's
        // plugin-utils, which the bin finds in the site's node_modules.
        await fs.mkdir(path.join(added, 'node_modules', '@nera-static'), { recursive: true })
        await fs.symlink(PLUGIN_UTILS, path.join(added, 'node_modules', '@nera-static', 'plugin-utils'), 'dir')
        const viaAdd = await addPlugin(name, {
            cwd: added,
            runNpm: fakeNpm({ node_modules: true }),
            stdio: 'pipe',
            log: () => {},
        })

        // pluginFiles over the original site, its files written into a copy.
        const paths = Object.keys(await snapshot(original))
        const read = (file) => fs.readFile(path.join(original, file), 'utf-8')
        const execNpm = fakeNpm({ node_modules: false })
        const viaFiles = await pluginFiles(name, { paths, read, execNpm, tmpdir: tmp, log: () => {} })
        for (const { path: file, content } of viaFiles.files) {
            await fs.mkdir(path.dirname(path.join(applied, file)), { recursive: true })
            await fs.writeFile(path.join(applied, file), content)
        }

        expect(viaFiles).toMatchObject({
            plugin: viaAdd.plugin,
            version: VERSION,
            config: viaAdd.config,
            templates: viaAdd.templates,
        })
        expect(viaAdd.config.status).toBe('copied')
        const result = await snapshot(applied)
        expect(result).toEqual(await snapshot(added))
        expect(JSON.parse(result['package.json']).dependencies).toEqual({ [viaAdd.plugin]: `^${VERSION}` })

        // The bin really published (alpha), and only .pug files; beta has none.
        const published = Object.keys(result).filter((file) => file.includes('/vendor/')).sort()
        expect(viaAdd.templates).toBe(vendor ? 'published' : 'none')
        expect(published).toEqual(vendor ? [`${vendor}/alpha.pug`, `${vendor}/partials/item.pug`] : [])

        // pluginFiles ran nothing of the package and left only its fixtures.
        expect(execNpm.mock.calls.map(([args]) => args[0])).toEqual(['install', 'pack'])
        expect((await fs.readdir(tmp)).sort()).toEqual(['added', 'applied', 'fixtures', 'original'])
    })
})
