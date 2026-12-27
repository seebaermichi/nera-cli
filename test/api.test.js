import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import path from 'node:path'
import fs from 'node:fs/promises'
import os from 'node:os'
import * as api from '@nera-static/nera'
import { BUNDLED_STARTERS as bundledStarters } from '../src/starters.js'
import { linkServer } from './helpers/link-server.js'
import { githubPages } from '../src/publish/pages.js'
import { netlify } from '../src/publish/netlify.js'
import { renderWorkflow, writeWorkflow, WORKFLOW_FILE, GENERATED_HEADER } from '../src/publish/workflow.js'

// The public entry point, imported by package name the way @nera-static/mcp
// does (a self-reference through the `exports` map).

const PACKAGE_ROOT = path.resolve(import.meta.dirname, '..')

let workdir, stdout

beforeEach(async () => {
    workdir = await fs.mkdtemp(path.join(os.tmpdir(), 'nera-cli-api-'))
    stdout = vi.spyOn(process.stdout, 'write')
})

afterEach(async () => {
    stdout.mockRestore()
    vi.restoreAllMocks()
    await fs.rm(workdir, { recursive: true, force: true })
})

// A built page that is clean except for its missing `lang` (a11y-html-lang).
const PAGE_WITHOUT_LANG =
    '<!DOCTYPE html>\n<html>\n  <head>\n    <title>T</title>\n  </head>\n  <body>\n    <a href="#main">Skip</a><main id="main"><h1>Hi</h1></main><footer><a href="/imprint.html">Imprint</a> <a href="/privacy.html">Privacy</a></footer>\n  </body>\n</html>\n'

describe('the @nera-static/nera entry point', () => {
    it('exports exactly the public API', () => {
        expect(Object.keys(api).sort()).toEqual([
            'BUNDLED_STARTERS',
            'CatalogError',
            'DEPLOY_WORKFLOW_PATH',
            'GITHUB_APP_INSTALL_PAGE',
            'addPlugin',
            'appConfigWithBasePath',
            'basePathOf',
            'check',
            'checkExternal',
            'createRepository',
            'createSite',
            'enablePages',
            'hasErrors',
            'isValidRepoName',
            'listCatalog',
            'listStarters',
            'pluginFiles',
            'renderDeployWorkflow',
            'siteFiles',
            'validate',
            'validateProjectName',
        ])
        expect(api.BUNDLED_STARTERS).toBe(bundledStarters)
    })

    it('keeps @nera-static/nera/package.json resolvable, and the bin and skill by path', async () => {
        const require = createRequire(import.meta.filename)
        const manifest = require.resolve('@nera-static/nera/package.json')
        expect(manifest).toBe(path.join(PACKAGE_ROOT, 'package.json'))
        const root = path.dirname(manifest)
        await expect(fs.access(path.join(root, 'bin', 'nera.js'))).resolves.toBeUndefined()
        await expect(fs.access(path.join(root, 'skills', 'nera', 'SKILL.md'))).resolves.toBeUndefined()
    })

    it('does not load vite or chokidar on import', () => {
        // A fresh process records every module the import resolves.
        const script = [
            'import { registerHooks } from "node:module"',
            'const urls = []',
            'registerHooks({ resolve(specifier, context, next) { const r = next(specifier, context); urls.push(r.url); return r } })',
            'await import("@nera-static/nera")',
            'process.stdout.write(JSON.stringify(urls))',
        ].join('\n')
        const urls = JSON.parse(
            execFileSync(process.execPath, ['--input-type=module', '-e', script], {
                cwd: PACKAGE_ROOT,
                encoding: 'utf8',
            }),
        )
        expect(urls.some((url) => url.endsWith('/src/index.js'))).toBe(true)
        expect(urls.filter((url) => /\/node_modules\/(vite|chokidar)\//.test(url))).toEqual([])
    })
})

describe('validateProjectName', () => {
    it('returns a valid project name unchanged', () => {
        expect(api.validateProjectName('my-site_2.0')).toBe('my-site_2.0')
    })

    it.each(['', '   ', '../evil', '.hidden', '-flag', 'a b', 'a/b', 42])(
        'refuses %j with the very error createSite rejects with, before anything is written',
        async (name) => {
            let refusal
            try {
                api.validateProjectName(name)
            } catch (error) {
                refusal = error
            }
            expect(refusal).toBeInstanceOf(Error)
            await expect(api.createSite(name, { cwd: workdir, install: false, log: () => {} }))
                .rejects.toThrow(new Error(refusal.message))
            expect(await fs.readdir(workdir)).toEqual([])
        },
    )

    it('refuses `.`, which createSite takes as "scaffold into cwd" rather than a name', () => {
        expect(() => api.validateProjectName('.')).toThrow(/Invalid project name/)
    })
})

describe('isValidRepoName and GITHUB_APP_INSTALL_PAGE', () => {
    it('says whether GitHub takes a name for a repository, without throwing', () => {
        for (const name of ['my-bakery', 'site.v2', '.github', 'x'.repeat(100)]) {
            expect(api.isValidRepoName(name), name).toBe(true)
        }
        for (const name of ['', '.', '..', 'a b', 'a/b', 'site.git', 'SITE.GIT', 'x'.repeat(101), undefined]) {
            expect(api.isValidRepoName(name), String(name)).toBe(false)
        }
    })

    it('refuses the very names createRepository refuses before any request', async () => {
        const fetch = vi.fn()
        for (const name of ['site.git', '..', 'a/b']) {
            expect(api.isValidRepoName(name)).toBe(false)
            await expect(api.createRepository({ token: 't', fetch, name, log: () => {} })).rejects.toMatchObject({ code: 'invalid_name' })
        }
        expect(fetch).not.toHaveBeenCalled()
    })

    it('names the install page of the Nera Static GitHub App, the one a not_permitted error names', async () => {
        expect(api.GITHUB_APP_INSTALL_PAGE).toBe('https://github.com/apps/nera-static/installations/new')
        const fetch = async () => Response.json({ message: 'Resource not accessible by integration' }, { status: 403 })
        await expect(api.createRepository({ token: 't', fetch, name: 'site', log: () => {} }))
            .rejects.toMatchObject({ code: 'not_permitted', message: expect.stringContaining(api.GITHUB_APP_INSTALL_PAGE) })
    })
})

describe('createSite', () => {
    it('creates a site without writing to stdout, its log going to stderr', async () => {
        const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
        const { dir, firstSteps } = await api.createSite('site', { cwd: workdir, install: false })
        expect(dir).toBe(path.join(workdir, 'site'))
        expect(firstSteps).toBeNull()
        await expect(fs.access(path.join(dir, 'config', 'app.yaml'))).resolves.toBeUndefined()
        expect(stdout).not.toHaveBeenCalled()
        expect(stderr.mock.calls.map(([chunk]) => chunk).join('')).toContain('✅ Done!')
    })

    it('sends every line to an injected log instead', async () => {
        const stderr = vi.spyOn(process.stderr, 'write')
        const lines = []
        await api.createSite('site', { cwd: workdir, install: false, log: (line) => lines.push(line) })
        expect(lines).toContain('✅ Done!')
        expect(stdout).not.toHaveBeenCalled()
        expect(stderr).not.toHaveBeenCalled()
    })

    it('runs npm install with stdin closed and its output on stderr', async () => {
        const calls = []
        const execNpm = (args, options) => {
            calls.push({ args, options })
            return '10.9.2\n'
        }
        await api.createSite('site', { cwd: workdir, execNpm, log: () => {} })
        const install = calls.find((call) => call.args[0] === 'install')
        expect(install.options.stdio).toEqual(['ignore', 2, 2])
        expect(stdout).not.toHaveBeenCalled()
    })

    it('passes env and signal to every npm call, and names a theme package on the install', async () => {
        const calls = []
        const execNpm = async (args, options) => {
            calls.push({ args, options })
            return '10.9.2\n'
        }
        const env = { PATH: '/shim' }
        const controller = new AbortController()
        await api.createSite('site', {
            cwd: workdir,
            theme: 'blog',
            env,
            signal: controller.signal,
            execNpm,
            log: () => {},
        })
        expect(calls.map((call) => call.args)).toEqual([['--version'], ['install', '@nera-static/theme-blog']])
        for (const { options } of calls) {
            expect(options.env).toBe(env)
            expect(options.signal).toBe(controller.signal)
        }
        expect(stdout).not.toHaveBeenCalled()
    })

    it('rejects with the reason of an aborted signal, writing nothing', async () => {
        const controller = new AbortController()
        const reason = new Error('stop')
        controller.abort(reason)
        const execNpm = vi.fn()
        await expect(
            api.createSite('site', { cwd: workdir, signal: controller.signal, execNpm, log: () => {} }),
        ).rejects.toBe(reason)
        expect(execNpm).not.toHaveBeenCalled()
        await expect(fs.access(path.join(workdir, 'site'))).rejects.toThrow()
        expect(stdout).not.toHaveBeenCalled()
    })

    it('an abort during the install removes the new folder', async () => {
        const controller = new AbortController()
        const execNpm = async (args, { signal }) => {
            if (args[0] === '--version') return '10.9.2\n'
            controller.abort()
            signal.throwIfAborted()
        }
        await expect(
            api.createSite('site', { cwd: workdir, signal: controller.signal, execNpm, log: () => {} }),
        ).rejects.toMatchObject({ name: 'AbortError' })
        await expect(fs.access(path.join(workdir, 'site'))).rejects.toThrow()
        expect(stdout).not.toHaveBeenCalled()
    })
})

describe('createRepository', () => {
    // A fetch stand-in for api.github.com: no network, and the token is fake.
    const fakeFetch = (status, body) => {
        const calls = []
        const fetch = async (url, init) => {
            calls.push({ url, init })
            return { ok: status < 300, status, statusText: '', text: async () => JSON.stringify(body) }
        }
        return { fetch, calls }
    }
    const repo = {
        name: 'site',
        full_name: 'octo/site',
        owner: { login: 'octo' },
        private: false,
        default_branch: 'main',
        html_url: 'https://github.com/octo/site',
    }

    it('creates the repository with a token, writing nothing to stdout or disk, its log on stderr', async () => {
        vi.spyOn(process, 'cwd').mockReturnValue(workdir)
        const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
        const { fetch, calls } = fakeFetch(201, repo)
        const result = await api.createRepository({ token: 'ghu_fake', fetch, name: 'site' })

        expect(calls.map(({ url, init }) => `${init.method} ${url}`)).toEqual(['POST https://api.github.com/user/repos'])
        expect(JSON.parse(calls[0].init.body)).toEqual({ name: 'site', private: false, auto_init: true })
        expect(result).toEqual({
            repository: 'octo/site',
            owner: 'octo',
            name: 'site',
            private: false,
            defaultBranch: 'main',
            htmlUrl: 'https://github.com/octo/site',
            created: true,
            publishConfig: { path: 'config/publish.yaml', content: 'repository: octo/site\n' },
        })
        const logged = stderr.mock.calls.map(([chunk]) => chunk).join('')
        expect(logged).toContain('Creating the public repository site on GitHub…')
        expect(logged).not.toContain('--private')
        expect(logged).not.toContain('ghu_fake')
        expect(stdout).not.toHaveBeenCalled()
        expect(await fs.readdir(workdir)).toEqual([])
    })

    it('sends every line to an injected log instead, and rejects with a code', async () => {
        const stderr = vi.spyOn(process.stderr, 'write')
        const lines = []
        const log = (line) => lines.push(line)
        const { fetch } = fakeFetch(403, { message: 'Resource not accessible by integration' })
        await expect(api.createRepository({ token: 'ghu_fake', fetch, name: 'site', private: true, log }))
            .rejects.toMatchObject({ code: 'not_permitted' })
        await expect(api.createRepository({ token: 'ghu_fake', fetch, name: 'a b', log }))
            .rejects.toMatchObject({ code: 'invalid_name' })
        expect(lines[0]).toBe('Creating the private repository site on GitHub…')
        expect(lines).toHaveLength(2)
        expect(stdout).not.toHaveBeenCalled()
        expect(stderr).not.toHaveBeenCalled()
    })
})

describe('enablePages and appConfigWithBasePath', () => {
    // A fetch stand-in for api.github.com that has no Pages site for the
    // repository yet: no network, and the token is fake.
    const fakeFetch = (enabled) => {
        const calls = []
        const fetch = async (url, init) => {
            calls.push(`${init.method} ${url}`)
            const [status, body] = init.method === 'GET' ? [404, { message: 'Not Found' }] : enabled
            return { ok: status < 300, status, statusText: '', text: async () => JSON.stringify(body) }
        }
        return { fetch, calls }
    }
    const repository = { repository: 'octo/site', owner: 'octo', name: 'site', private: true }

    it('switches Pages on with a token, writing nothing to stdout or disk, its log on stderr', async () => {
        vi.spyOn(process, 'cwd').mockReturnValue(workdir)
        const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
        const { fetch, calls } = fakeFetch([201, { html_url: 'https://octo.github.io/site/', build_type: 'workflow' }])
        const result = await api.enablePages({ token: 'ghu_fake', fetch, repository })

        expect(calls).toEqual([
            'GET https://api.github.com/repos/octo/site/pages',
            'POST https://api.github.com/repos/octo/site/pages',
        ])
        expect(result).toEqual({ htmlUrl: 'https://octo.github.io/site/', basePath: '/site', buildType: 'workflow' })
        const logged = stderr.mock.calls.map(([chunk]) => chunk).join('')
        expect(logged).toBe('Switching on GitHub Pages for octo/site…\n')
        expect(stdout).not.toHaveBeenCalled()
        expect(await fs.readdir(workdir)).toEqual([])

        expect(api.appConfigWithBasePath('lang: en\n', result.basePath)).toBe('lang: en\nbase_path: /site\n')
        expect(stdout).not.toHaveBeenCalled()
    })

    it('sends every line to an injected log instead, and rejects with a code', async () => {
        const stderr = vi.spyOn(process.stderr, 'write')
        const lines = []
        const { fetch } = fakeFetch([422, { message: 'Your current plan does not support GitHub Pages for this repository.' }])
        await expect(api.enablePages({ token: 'ghu_fake', fetch, repository, log: (line) => lines.push(line) }))
            .rejects.toMatchObject({ code: 'pages_private_plan' })
        expect(lines).toEqual(['Switching on GitHub Pages for octo/site…'])
        expect(stdout).not.toHaveBeenCalled()
        expect(stderr).not.toHaveBeenCalled()
    })
})

describe('addPlugin', () => {
    let site

    beforeEach(async () => {
        site = path.join(workdir, 'site')
        await fs.mkdir(site)
        await fs.writeFile(
            path.join(site, 'package.json'),
            JSON.stringify({ name: 'site', dependencies: { '@nera-static/nera': '^1.25.0' } }),
        )
    })

    // A fake `npm install` that lays a plugin with a default config and a
    // template bin into the site's node_modules.
    const runNpm = vi.fn(async (args, { cwd }) => {
        const dir = path.join(cwd, 'node_modules', '@nera-static', 'plugin-x')
        await fs.mkdir(path.join(dir, 'config'), { recursive: true })
        await fs.mkdir(path.join(dir, 'bin'))
        await fs.writeFile(
            path.join(dir, 'package.json'),
            JSON.stringify({ name: '@nera-static/plugin-x', bin: { 'nera-x': 'bin/publish-template.js' } }),
        )
        await fs.writeFile(path.join(dir, 'config', 'x.yaml'), 'enabled: true\n')
        await fs.writeFile(path.join(dir, 'bin', 'publish-template.js'), '')
    })

    it('adds a plugin without writing to stdout, its children and log on stderr', async () => {
        const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
        const runNode = vi.fn(async () => '')
        const env = { PATH: '/shim' }
        const result = await api.addPlugin('x', { cwd: site, env, runNpm, runNode })
        expect(result).toEqual({
            plugin: '@nera-static/plugin-x',
            config: { file: 'config/x.yaml', status: 'copied' },
            templates: 'published',
        })
        for (const fake of [runNpm, runNode]) {
            expect(fake.mock.calls.at(-1)[1]).toMatchObject({ cwd: site, stdio: ['ignore', 2, 2], env })
        }
        expect(stdout).not.toHaveBeenCalled()
        expect(stderr.mock.calls.map(([chunk]) => chunk).join('')).toContain('✅ Added @nera-static/plugin-x')
    })

    it('sends every line to an injected log instead', async () => {
        const stderr = vi.spyOn(process.stderr, 'write')
        const lines = []
        await api.addPlugin('x', { cwd: site, runNpm, runNode: async () => '', log: (line) => lines.push(line) })
        expect(lines).toContain('✅ Added @nera-static/plugin-x')
        expect(stdout).not.toHaveBeenCalled()
        expect(stderr).not.toHaveBeenCalled()
    })
})

describe('pluginFiles', () => {
    // A fake npm: `install` adds the plugin to package.json and the lockfile
    // in its cwd, `pack` writes a tarball of a plugin with a default config.
    const execNpm = vi.fn(async (args, { cwd }) => {
        if (args[0] === 'install') {
            const manifest = JSON.parse(await fs.readFile(path.join(cwd, 'package.json'), 'utf-8'))
            manifest.dependencies = { '@nera-static/plugin-x': '^1.0.0' }
            await fs.writeFile(path.join(cwd, 'package.json'), JSON.stringify(manifest))
            await fs.writeFile(
                path.join(cwd, 'package-lock.json'),
                JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/@nera-static/plugin-x': { version: '1.0.0' } } }),
            )
            return ''
        }
        const source = path.join(workdir, 'source')
        await fs.mkdir(path.join(source, 'package', 'config'), { recursive: true })
        await fs.writeFile(path.join(source, 'package', 'package.json'), '{"name":"@nera-static/plugin-x"}')
        await fs.writeFile(path.join(source, 'package', 'config', 'x.yaml'), 'enabled: true\n')
        const dest = args[args.indexOf('--pack-destination') + 1]
        execFileSync('tar', ['-czf', path.join(dest, 'x.tgz'), 'package'], { cwd: source, stdio: 'ignore' })
        await fs.rm(source, { recursive: true })
        return ''
    })
    const files = { 'package.json': JSON.stringify({ name: 'site', devDependencies: { '@nera-static/nera': '^1.35.0' } }) }
    const site = { paths: Object.keys(files), read: (file) => files[file] }

    it('returns the file changes without writing to stdout or disk, its log on stderr', async () => {
        const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
        const result = await api.pluginFiles('x', { ...site, execNpm, tmpdir: workdir })
        expect(result).toMatchObject({
            plugin: '@nera-static/plugin-x',
            version: '1.0.0',
            config: { file: 'config/x.yaml', status: 'copied' },
            templates: 'none',
        })
        expect(result.files.map((file) => file.path)).toEqual(['package.json', 'package-lock.json', 'config/x.yaml'])
        expect(stderr.mock.calls.map(([chunk]) => chunk).join('')).toContain('Resolving @nera-static/plugin-x')
        expect(stdout).not.toHaveBeenCalled()
        expect(await fs.readdir(workdir)).toEqual([])
    })

    it('sends every line to an injected log instead', async () => {
        const stderr = vi.spyOn(process.stderr, 'write')
        const lines = []
        await api.pluginFiles('x', { ...site, execNpm, tmpdir: workdir, log: (line) => lines.push(line) })
        expect(lines.some((line) => line.includes('Resolving @nera-static/plugin-x'))).toBe(true)
        expect(stdout).not.toHaveBeenCalled()
        expect(stderr).not.toHaveBeenCalled()
    })
})

describe('validate and check', () => {
    let site

    beforeEach(async () => {
        site = (await api.createSite('site', { cwd: workdir, install: false, log: () => {} })).dir
    })

    it('validate returns the validator records for the site in cwd', async () => {
        expect(api.validate({ cwd: site })).toEqual([])
        await fs.writeFile(path.join(site, 'pages', 'index.md'), '---\nlayout: pages/nope.pug\n---\n# x\n')
        const results = api.validate({ cwd: site })
        expect(results).toContainEqual(
            expect.objectContaining({ file: 'pages/index.md', severity: 'error', rule: 'layout-unresolved' }),
        )
        expect(api.hasErrors(results)).toBe(true)
        expect(stdout).not.toHaveBeenCalled()
    })

    it('check returns the output records, and throws before a build', async () => {
        expect(() => api.check({ cwd: site })).toThrow('run `nera build` first')
        await fs.mkdir(path.join(site, 'public'))
        await fs.writeFile(path.join(site, 'public', 'index.html'), PAGE_WITHOUT_LANG)
        const results = api.check({ cwd: site })
        expect(results).toContainEqual(expect.objectContaining({ rule: 'a11y-html-lang', severity: 'warning' }))
        expect(api.hasErrors(results)).toBe(false)
        expect(stdout).not.toHaveBeenCalled()
    })

    it('checkExternal resolves the findings about other sites, and rejects before a build', async () => {
        await expect(api.checkExternal({ cwd: site })).rejects.toThrow('run `nera build` first')
        const server = await linkServer()
        try {
            await fs.mkdir(path.join(site, 'public'))
            await fs.writeFile(
                path.join(site, 'public', 'index.html'),
                PAGE_WITHOUT_LANG.replace('<h1>', `<a href="${server.base}/404">x</a><h1>`),
            )
            expect(await api.checkExternal({ cwd: site })).toEqual([
                expect.objectContaining({ rule: 'link-external', status: 'broken', url: `${server.base}/404` }),
            ])
            expect(stdout).not.toHaveBeenCalled()
        } finally {
            await server.close()
        }
    })
})

describe('renderDeployWorkflow', () => {
    // A host context shaped like the one `nera publish` hands writeWorkflow,
    // so a deployJob that started to depend on it would make the text differ.
    const hostLikeCtx = {
        cwd: '/elsewhere',
        repository: { owner: 'octo', name: 'site', repository: 'octo/site', private: false },
        user: { login: 'octo' },
        options: { target: 'github-pages' },
        config: { target: 'github-pages', repository: 'octo/site' },
        interactive: false,
        log: () => {},
    }

    it('returns the very file nera publish writes for GitHub Pages, by default and by id', async () => {
        await writeWorkflow(githubPages, hostLikeCtx, workdir)
        const written = await fs.readFile(path.join(workdir, WORKFLOW_FILE), 'utf-8')
        expect(written.split('\n')[0]).toBe(GENERATED_HEADER)
        expect(await api.renderDeployWorkflow()).toBe(written)
        expect(await api.renderDeployWorkflow({ target: 'github-pages' })).toBe(written)
        expect(stdout).not.toHaveBeenCalled()
    })

    it('returns the Netlify workflow for target netlify', async () => {
        await writeWorkflow(netlify, hostLikeCtx, workdir)
        const written = await fs.readFile(path.join(workdir, WORKFLOW_FILE), 'utf-8')
        const text = await api.renderDeployWorkflow({ target: 'netlify' })
        expect(text).toBe(written)
        expect(text).toBe(await renderWorkflow(netlify))
        expect(text).not.toBe(await api.renderDeployWorkflow())
        expect(stdout).not.toHaveBeenCalled()
    })

    it('is written to DEPLOY_WORKFLOW_PATH, a posix path on every OS', async () => {
        expect(api.DEPLOY_WORKFLOW_PATH).toBe('.github/workflows/deploy.yml')
        expect(api.DEPLOY_WORKFLOW_PATH.split('/').join(path.sep)).toBe(WORKFLOW_FILE)
        await writeWorkflow(githubPages, hostLikeCtx, workdir)
        const written = await fs.readFile(path.join(workdir, ...api.DEPLOY_WORKFLOW_PATH.split('/')), 'utf-8')
        expect(written).toBe(await api.renderDeployWorkflow())
    })

    it('rejects an unknown target, naming the available ones', async () => {
        await expect(api.renderDeployWorkflow({ target: 'pages' })).rejects.toThrow(
            'Unknown publish target "pages". Available targets: github-pages, netlify.',
        )
        expect(stdout).not.toHaveBeenCalled()
    })
})

describe('basePathOf', () => {
    it('is the path of a project page without its trailing slash, and empty for the root', () => {
        expect(api.basePathOf('https://octo.github.io/site/')).toBe('/site')
        expect(api.basePathOf('https://octo.github.io/')).toBe('')
        expect(api.basePathOf('https://www.example.com')).toBe('')
    })
})
