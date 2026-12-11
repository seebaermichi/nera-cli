import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
    ensureInstallation,
    ensureRepository,
    createRepository,
    INSTALL_PAGE,
    INSTALL_LINES,
    INSTALL_POLL_MS,
    INSTALL_TIMEOUT_MS,
    PRIVATE_NOTE,
    GITHUB_APP_INSTALL,
} from '../src/publish/repository.js'
import {
    readPublishConfig,
    writePublishConfig,
    renderPublishConfig,
    isValidRepoName,
    parseRepository,
    PUBLISH_CONFIG,
} from '../src/publish/site-config.js'
import { GitHubError } from '../src/publish/github.js'
import { FAKE_TOKEN, fakeClock, fakeGitHub, recorder } from './helpers/fake-github.js'

// The installation check and the repository of `nera publish` (ROADMAP-ai.md
// L6 step 3). GitHub is a stub behind the real github.js client, the clock is
// fake: no test uses the network or a real token.

// The error for octo/site when Nera Static cannot use it, on both paths: no
// push permission when reused, and "already exists" after a 404.
const REACH_ERROR = 'Your repository site exists, but Nera Static cannot reach it. Add it to the app\'s installation at https://github.com/settings/installations, or choose another name with --repo <name>.'

const installation = (login = 'octo', slug = 'nera-static') => ({
    id: 42,
    app_slug: slug,
    account: { login },
    repository_selection: 'selected',
})

const repoObject = (owner, name, extra = {}) => ({
    name,
    full_name: `${owner}/${name}`,
    owner: { login: owner },
    private: false,
    default_branch: 'main',
    html_url: `https://github.com/${owner}/${name}`,
    ...extra,
})

describe('ensureInstallation', () => {
    it('returns the installation at once when Nera Static is installed', async () => {
        const { client, requests } = fakeGitHub({
            'GET /user/installations?per_page=100': () => [200, { total_count: 1, installations: [installation()] }],
        })
        const { log, lines } = recorder()
        const opened = []
        const result = await ensureInstallation({ client, login: 'octo', tty: true, open: (u) => opened.push(u), log })
        expect(result.id).toBe(42)
        expect(requests).toHaveLength(1)
        expect(lines).toEqual([])
        expect(opened).toEqual([])
    })

    it('without an installation: explains, prints and opens the install page, waits, then continues', async () => {
        const { client, requests } = fakeGitHub({
            'GET /user/installations?per_page=100': [
                () => [200, { total_count: 0, installations: [] }],
                () => [200, { total_count: 0, installations: [] }],
                () => [200, { total_count: 1, installations: [installation()] }],
            ],
        })
        const clock = fakeClock()
        const { log, lines } = recorder()
        const opened = []
        const result = await ensureInstallation({ client, login: 'octo', tty: true, open: (u) => opened.push(u), log, ...clock })

        expect(result.account.login).toBe('octo')
        expect(requests).toHaveLength(3)
        expect(clock.sleeps).toEqual([INSTALL_POLL_MS, INSTALL_POLL_MS])
        expect(opened).toEqual([INSTALL_PAGE])
        expect(INSTALL_PAGE).toBe('https://github.com/apps/nera-static/installations/new')
        expect(lines.slice(0, INSTALL_LINES.length)).toEqual(INSTALL_LINES)
        expect(lines).toContain(`Install it at ${INSTALL_PAGE}`)
        expect(lines.join('\n')).toMatch(/All repositories/)
        expect(lines.at(-1)).toBe('Nera Static is installed on octo.')
    })

    it('never opens a browser without a TTY, but still prints the page', async () => {
        const { client } = fakeGitHub({
            'GET /user/installations?per_page=100': [
                () => [200, { installations: [] }],
                () => [200, { installations: [installation()] }],
            ],
        })
        const opened = []
        const { log, lines } = recorder()
        await ensureInstallation({ client, login: 'octo', tty: false, open: (u) => opened.push(u), log, ...fakeClock() })
        expect(opened).toEqual([])
        expect(lines).toContain(`Install it at ${INSTALL_PAGE}`)
    })

    it('ignores other apps and installations on other accounts', async () => {
        const { client, requests } = fakeGitHub({
            'GET /user/installations?per_page=100': [
                () => [200, { installations: [installation('octo', 'other-app'), installation('some-org')] }],
                () => [200, { installations: [installation('some-org'), installation('octo')] }],
            ],
        })
        const result = await ensureInstallation({ client, login: 'octo', tty: false, log: () => {}, ...fakeClock() })
        expect(result.account.login).toBe('octo')
        expect(requests).toHaveLength(2)
    })

    it('gives up after the timeout, naming the install page', async () => {
        const { client, requests } = fakeGitHub({
            'GET /user/installations?per_page=100': () => [200, { installations: [] }],
        })
        const clock = fakeClock()
        await expect(ensureInstallation({ client, login: 'octo', tty: false, log: () => {}, ...clock }))
            .rejects.toThrow(`Install it at ${INSTALL_PAGE}, then run nera publish again.`)
        expect(clock.sleeps).toHaveLength(INSTALL_TIMEOUT_MS / INSTALL_POLL_MS)
        expect(requests).toHaveLength(INSTALL_TIMEOUT_MS / INSTALL_POLL_MS + 1)
    })
})

describe('ensureInstallation — machine-readable events', () => {
    const required = { event: 'action_required', action: { kind: 'github_app_install', url: INSTALL_PAGE } }
    const done = { event: 'action_done', kind: 'github_app_install' }

    // ensureInstallation with log and emit recorded in one timeline.
    async function runInstall(installations, clock = fakeClock()) {
        const { client } = fakeGitHub({ 'GET /user/installations?per_page=100': installations })
        const events = []
        const timeline = []
        let error
        try {
            await ensureInstallation({
                client,
                login: 'octo',
                tty: false,
                log: (line) => timeline.push(line),
                emit: (event) => {
                    events.push(event)
                    timeline.push(event)
                },
                ...clock,
            })
        } catch (err) {
            error = err
        }
        return { events, timeline, error }
    }

    it('emits action_required with the install page, then action_done, each right after its line', async () => {
        const { events, timeline } = await runInstall([
            () => [200, { installations: [] }],
            () => [200, { installations: [installation()] }],
        ])
        expect(GITHUB_APP_INSTALL).toBe('github_app_install')
        expect(events).toEqual([required, done])
        expect(timeline[timeline.indexOf(`Install it at ${INSTALL_PAGE}`) + 1]).toEqual(required)
        expect(timeline.at(-2)).toBe('Nera Static is installed on octo.')
        expect(timeline.at(-1)).toEqual(done)
        expect(JSON.stringify(events)).not.toContain(FAKE_TOKEN)
    })

    it('emits nothing when the app is already installed', async () => {
        const { events } = await runInstall(() => [200, { installations: [installation()] }])
        expect(events).toEqual([])
    })

    it('emits no action_done when the installation never appears', async () => {
        const { events, error } = await runInstall(() => [200, { installations: [] }])
        expect(error.message).toContain('was not installed within')
        expect(events).toEqual([required])
    })
})

describe('ensureRepository', () => {
    let site

    beforeEach(async () => {
        site = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'nera-repo-')), 'my-site')
        await fs.mkdir(site)
    })

    afterEach(async () => {
        await fs.rm(path.dirname(site), { recursive: true, force: true })
    })

    const created = (body) => [201, repoObject('octo', body.name, { private: body.private })]

    it('creates a public repository named after the folder, with auto_init, and records it', async () => {
        const { client, requests } = fakeGitHub({ 'POST /user/repos': created })
        const { log, lines } = recorder()
        const result = await ensureRepository({ client, cwd: site, log })

        expect(requests.map((r) => r.route)).toEqual(['POST /user/repos'])
        expect(requests[0].body).toEqual({ name: 'my-site', private: false, auto_init: true })
        expect(result).toEqual({
            repository: 'octo/my-site',
            owner: 'octo',
            name: 'my-site',
            private: false,
            defaultBranch: 'main',
            htmlUrl: 'https://github.com/octo/my-site',
            created: true,
        })
        expect(await readPublishConfig(site)).toEqual({ repository: 'octo/my-site' })
        expect(lines.join('\n')).toMatch(/--private/)
        expect(lines).not.toContain(PRIVATE_NOTE)
    })

    it('uses --repo and --private, with the GitHub Pages plan note', async () => {
        const { client, requests } = fakeGitHub({ 'POST /user/repos': created })
        const { log, lines } = recorder()
        const result = await ensureRepository({ client, cwd: site, options: { repo: 'blog.v2', private: true }, log })

        expect(requests[0].body).toEqual({ name: 'blog.v2', private: true, auto_init: true })
        expect(result.private).toBe(true)
        expect(lines).toContain(PRIVATE_NOTE)
        expect(await readPublishConfig(site)).toEqual({ repository: 'octo/blog.v2' })
    })

    it('reuses the repository in config/publish.yaml while GitHub has it, also with no permissions field', async () => {
        await writePublishConfig({ target: 'fake-host', repository: 'octo/site' }, site)
        const { client, requests } = fakeGitHub({
            'GET /repos/octo/site': () => [200, repoObject('octo', 'site', { default_branch: 'trunk' })],
        })
        const config = await readPublishConfig(site)
        const result = await ensureRepository({ client, cwd: site, config, log: () => {} })

        expect(requests.map((r) => r.route)).toEqual(['GET /repos/octo/site'])
        expect(result).toMatchObject({ repository: 'octo/site', defaultBranch: 'trunk', created: false })
    })

    it('reuses a configured repository whose permissions report push', async () => {
        await writePublishConfig({ repository: 'octo/site' }, site)
        const { client } = fakeGitHub({
            'GET /repos/octo/site': () => [200, repoObject('octo', 'site', { permissions: { admin: false, push: true, pull: true } })],
        })
        const config = await readPublishConfig(site)
        const result = await ensureRepository({ client, cwd: site, config, log: () => {} })
        expect(result).toMatchObject({ repository: 'octo/site', created: false })
    })

    it('a configured repository without push permission is the reach error, and nothing is created', async () => {
        await writePublishConfig({ repository: 'octo/site' }, site)
        const { client, requests } = fakeGitHub({
            'GET /repos/octo/site': () => [200, repoObject('octo', 'site', { permissions: { admin: false, push: false, pull: true } })],
            'POST /user/repos': created,
        })
        const config = await readPublishConfig(site)
        const error = await ensureRepository({ client, cwd: site, config, log: () => {} }).catch((err) => err)

        expect(error.message).toBe(REACH_ERROR)
        expect(requests.map((r) => r.route)).toEqual(['GET /repos/octo/site'])
        expect(await readPublishConfig(site)).toEqual({ repository: 'octo/site' })
    })

    it('re-creates a configured repository that was deleted on GitHub instead of crashing', async () => {
        await writePublishConfig({ target: 'fake-host', repository: 'octo/site' }, site)
        const { client, requests } = fakeGitHub({ 'POST /user/repos': created })
        const { log, lines } = recorder()
        const result = await ensureRepository({ client, cwd: site, config: await readPublishConfig(site), log })

        expect(requests.map((r) => r.route)).toEqual(['GET /repos/octo/site', 'POST /user/repos'])
        expect(requests[1].body.name).toBe('site')
        expect(result.created).toBe(true)
        expect(lines.join('\n')).toMatch(/no repository octo\/site any more/)
        expect(await readPublishConfig(site)).toEqual({ target: 'fake-host', repository: 'octo/site' })
    })

    it('a configured repository the app cannot reach points to the installation settings', async () => {
        await writePublishConfig({ repository: 'octo/site' }, site)
        const { client } = fakeGitHub({
            'POST /user/repos': () => [422, { message: 'Repository creation failed.', errors: [{ message: 'name already exists on this account' }] }],
        })
        await expect(ensureRepository({ client, cwd: site, config: await readPublishConfig(site), log: () => {} }))
            .rejects.toThrow(REACH_ERROR)
    })

    it('creates a new repository when --repo names another than the configured one', async () => {
        await writePublishConfig({ repository: 'octo/site' }, site)
        const { client, requests } = fakeGitHub({ 'POST /user/repos': created })
        await ensureRepository({ client, cwd: site, options: { repo: 'other' }, config: await readPublishConfig(site), log: () => {} })

        expect(requests.map((r) => r.route)).toEqual(['POST /user/repos'])
        expect(await readPublishConfig(site)).toEqual({ repository: 'octo/other' })
    })

    it('a taken name is a clear error with a --repo hint, and nothing is recorded', async () => {
        const { client } = fakeGitHub({
            'POST /user/repos': () => [422, { message: 'Repository creation failed.', errors: [{ resource: 'Repository', field: 'name', message: 'name already exists on this account' }] }],
        })
        await expect(ensureRepository({ client, cwd: site, log: () => {} }))
            .rejects.toThrow('You already have a repository named my-site on GitHub. Choose another name with --repo <name>.')
        expect(await readPublishConfig(site)).toEqual({})
    })

    it('another 422 is passed on with GitHub\'s reason', async () => {
        const { client } = fakeGitHub({
            'POST /user/repos': () => [422, { message: 'Repository creation failed.', errors: [{ message: 'visibility is not allowed' }] }],
        })
        await expect(ensureRepository({ client, cwd: site, log: () => {} }))
            .rejects.toThrow('GitHub answered 422 to POST /user/repos: Repository creation failed. (visibility is not allowed)')
    })

    it('refuses an invalid --repo before any GitHub call', async () => {
        const { client, requests } = fakeGitHub({ 'POST /user/repos': created })
        for (const repo of ['my site', '..', 'site.git', 'a/b', 'x'.repeat(101)]) {
            await expect(ensureRepository({ client, cwd: site, options: { repo }, log: () => {} }))
                .rejects.toThrow(/not a valid GitHub repository name/)
        }
        await expect(ensureRepository({ client, cwd: site, options: { repo: 'my site' }, log: () => {} }))
            .rejects.toThrow('--repo my-site')
        await expect(ensureRepository({ client, cwd: site, options: { repo: '..' }, log: () => {} }))
            .rejects.toThrow(/e\.g\. --repo my-site$/)
        expect(requests).toEqual([])
    })

    it('refuses a folder name GitHub would not accept, suggesting --repo, before any call', async () => {
        const folder = path.join(path.dirname(site), 'My Site')
        await fs.mkdir(folder)
        const { client, requests } = fakeGitHub({ 'POST /user/repos': created })
        await expect(ensureRepository({ client, cwd: folder, log: () => {} }))
            .rejects.toThrow('The folder name "My Site" is not a valid GitHub repository name. Name the repository with --repo, e.g. --repo My-Site')
        expect(requests).toEqual([])
    })
})

describe('createRepository', () => {
    let workdir

    beforeEach(async () => {
        workdir = await fs.mkdtemp(path.join(os.tmpdir(), 'nera-create-repo-'))
    })

    afterEach(async () => {
        vi.restoreAllMocks()
        await fs.rm(workdir, { recursive: true, force: true })
    })

    const created = (body) => [201, repoObject('octo', body.name, { private: body.private })]
    const taken = () => [422, { message: 'Repository creation failed.', errors: [{ resource: 'Repository', field: 'name', message: 'name already exists on this account' }] }]

    it('creates a public repository with auto_init and returns the summary and config/publish.yaml', async () => {
        const { client, requests } = fakeGitHub({ 'POST /user/repos': created })
        const { log, lines } = recorder()
        const result = await createRepository({ client, name: 'my-site', log })

        expect(requests.map((r) => r.route)).toEqual(['POST /user/repos'])
        expect(requests[0].body).toEqual({ name: 'my-site', private: false, auto_init: true })
        expect(result).toEqual({
            repository: 'octo/my-site',
            owner: 'octo',
            name: 'my-site',
            private: false,
            defaultBranch: 'main',
            htmlUrl: 'https://github.com/octo/my-site',
            created: true,
            publishConfig: { path: 'config/publish.yaml', content: 'repository: octo/my-site\n' },
        })
        expect(lines).toEqual([
            'Creating the public repository my-site on GitHub…',
            'It is public: anyone can see the site\'s source.',
        ])
    })

    it('creates a private repository, with the GitHub Pages plan note', async () => {
        const { client, requests } = fakeGitHub({ 'POST /user/repos': created })
        const { log, lines } = recorder()
        const result = await createRepository({ client, name: 'blog.v2', private: true, log })

        expect(requests[0].body).toEqual({ name: 'blog.v2', private: true, auto_init: true })
        expect(result.private).toBe(true)
        expect(result.publishConfig.content).toBe('repository: octo/blog.v2\n')
        expect(lines).toEqual(['Creating the private repository blog.v2 on GitHub…', PRIVATE_NOTE])
    })

    it('builds its client from a token and a fetch', async () => {
        const { fetch, requests } = fakeGitHub({ 'POST /user/repos': created })
        const { log, lines } = recorder()
        const result = await createRepository({ token: 'ghu_another_fake_token', fetch, name: 'my-site', log })

        expect(result.repository).toBe('octo/my-site')
        expect(requests).toHaveLength(1)
        expect(requests[0].init.headers.Authorization).toBe('Bearer ghu_another_fake_token')
        expect(JSON.stringify([result, lines])).not.toContain('ghu_another_fake_token')
    })

    it('needs a client or a token', async () => {
        await expect(createRepository({ name: 'my-site', log: () => {} })).rejects.toThrow(TypeError)
    })

    it('refuses an invalid name with the code invalid_name, before any GitHub call or log line', async () => {
        const { client, requests } = fakeGitHub({ 'POST /user/repos': created })
        const { log, lines } = recorder()
        for (const name of ['my site', '..', 'site.git', 'a/b', 'x'.repeat(101), '', undefined]) {
            const error = await createRepository({ client, name, log }).catch((err) => err)
            expect(error).toBeInstanceOf(Error)
            expect(error.code).toBe('invalid_name')
            expect(error.message).toMatch(/not a valid GitHub repository name/)
        }
        await expect(createRepository({ client, name: 'my site', log }))
            .rejects.toThrow(/e\.g\. my-site$/)
        // The name is checked first, so not even a client is needed.
        await expect(createRepository({ name: 'my site', log })).rejects.toMatchObject({ code: 'invalid_name' })
        expect(requests).toEqual([])
        expect(lines).toEqual([])
    })

    it('a taken name is the code name_taken, with GitHub\'s error as cause', async () => {
        const { client } = fakeGitHub({ 'POST /user/repos': taken })
        const error = await createRepository({ client, name: 'my-site', log: () => {} }).catch((err) => err)

        expect(error.code).toBe('name_taken')
        expect(error.message).toBe('You already have a repository named my-site on GitHub. Choose another name with --repo <name>.')
        expect(error.cause).toBeInstanceOf(GitHubError)
        expect(error.cause.status).toBe(422)
    })

    it('a 403 is the code not_permitted, naming the install page and GitHub\'s reason', async () => {
        const { client } = fakeGitHub({
            'POST /user/repos': () => [403, { message: 'Resource not accessible by integration' }],
        })
        const error = await createRepository({ client, name: 'my-site', log: () => {} }).catch((err) => err)

        expect(error.code).toBe('not_permitted')
        expect(error.message).toBe(
            'GitHub did not let Nera Static create the repository my-site ' +
                '(GitHub answered 403 to POST /user/repos: Resource not accessible by integration). ' +
                `Install Nera Static on the account, or check what it may do there, at ${INSTALL_PAGE}`,
        )
        expect(error.message).not.toContain(FAKE_TOKEN)
        expect(error.cause.status).toBe(403)
    })

    it('tells the cases apart by the status of a client that is not github.js\'s', async () => {
        const failing = (status, message) => ({
            post: async () => {
                throw Object.assign(new Error(message), { status })
            },
        })
        await expect(createRepository({ client: failing(422, 'name already exists on this account'), name: 'my-site', log: () => {} }))
            .rejects.toMatchObject({ code: 'name_taken' })
        await expect(createRepository({ client: failing(403, 'Forbidden'), name: 'my-site', log: () => {} }))
            .rejects.toMatchObject({ code: 'not_permitted' })
    })

    it('passes any other failure on as the client\'s error, without a code: another 422, a rate limit\'s 403, a 500', async () => {
        const { client } = fakeGitHub({
            'POST /user/repos': [
                () => [422, { message: 'Repository creation failed.', errors: [{ message: 'visibility is not allowed' }] }],
                () => [403, { message: 'You have exceeded a secondary rate limit. Please wait a few minutes before you try again.' }],
                () => [500, { message: 'Server Error' }],
            ],
        })
        for (const status of [422, 403, 500]) {
            const error = await createRepository({ client, name: 'my-site', log: () => {} }).catch((err) => err)
            expect(error).toBeInstanceOf(GitHubError)
            expect(error.status).toBe(status)
            expect(error.code).toBeUndefined()
        }
    })

    it('returns the config/publish.yaml that ensureRepository writes into a new site', async () => {
        const site = path.join(workdir, 'my-site')
        await fs.mkdir(site)
        const routes = { 'POST /user/repos': created }
        await ensureRepository({ client: fakeGitHub(routes).client, cwd: site, log: () => {} })
        const { publishConfig } = await createRepository({ client: fakeGitHub(routes).client, name: 'my-site', log: () => {} })

        expect(path.join(...publishConfig.path.split('/'))).toBe(PUBLISH_CONFIG)
        expect(publishConfig.content).toBe(await fs.readFile(path.join(site, PUBLISH_CONFIG), 'utf-8'))
    })

    it('writes nothing into the working directory', async () => {
        vi.spyOn(process, 'cwd').mockReturnValue(workdir)
        const { client } = fakeGitHub({ 'POST /user/repos': [created, taken] })
        await createRepository({ client, name: 'my-site', log: () => {} })
        await expect(createRepository({ client, name: 'my-site', log: () => {} })).rejects.toMatchObject({ code: 'name_taken' })
        expect(await fs.readdir(workdir)).toEqual([])
    })
})

describe('ensureRepository on createRepository', () => {
    let site

    beforeEach(async () => {
        site = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'nera-repo-')), 'my-site')
        await fs.mkdir(site)
    })

    afterEach(async () => {
        await fs.rm(path.dirname(site), { recursive: true, force: true })
    })

    const created = (body) => [201, repoObject('octo', body.name, { private: body.private })]

    it('logs the lines of nera publish, the public one with its --private hint', async () => {
        const { log, lines } = recorder()
        await ensureRepository({ client: fakeGitHub({ 'POST /user/repos': created }).client, cwd: site, log })
        expect(lines).toEqual([
            'Creating the public repository my-site on GitHub…',
            'It is public: anyone can see the site\'s source. Use --private for a private repository.',
            `Created https://github.com/octo/my-site and recorded it in ${PUBLISH_CONFIG}`,
        ])
    })

    it('logs the plan note for a private one, and resolves no publishConfig', async () => {
        const { log, lines } = recorder()
        const result = await ensureRepository({
            client: fakeGitHub({ 'POST /user/repos': created }).client,
            cwd: site,
            options: { private: true },
            log,
        })
        expect(lines).toEqual([
            'Creating the private repository my-site on GitHub…',
            PRIVATE_NOTE,
            `Created https://github.com/octo/my-site and recorded it in ${PUBLISH_CONFIG}`,
        ])
        expect(Object.keys(result)).toEqual(['repository', 'owner', 'name', 'private', 'defaultBranch', 'htmlUrl', 'created'])
    })

    it('sets the repository in an existing config/publish.yaml, keeping its comments, target and netlify section', async () => {
        const before = '# where this site goes\ntarget: netlify # the host\nnetlify:\n    site_id: abc-123\n'
        await fs.mkdir(path.join(site, 'config'))
        await fs.writeFile(path.join(site, PUBLISH_CONFIG), before)
        await ensureRepository({ client: fakeGitHub({ 'POST /user/repos': created }).client, cwd: site, log: () => {} })

        const after = await fs.readFile(path.join(site, PUBLISH_CONFIG), 'utf-8')
        expect(after).toBe(`${before}repository: octo/my-site\n`)
        expect(after).toBe(renderPublishConfig({ repository: 'octo/my-site' }, before))
    })

    it('a 403 on create is the not_permitted error, and nothing is recorded', async () => {
        const { client } = fakeGitHub({ 'POST /user/repos': () => [403, { message: 'Resource not accessible by integration' }] })
        await expect(ensureRepository({ client, cwd: site, log: () => {} }))
            .rejects.toMatchObject({ code: 'not_permitted', message: expect.stringContaining(INSTALL_PAGE) })
        expect(await readPublishConfig(site)).toEqual({})
    })

    it('the invalid --repo and folder errors carry the code invalid_name', async () => {
        const { client } = fakeGitHub()
        await expect(ensureRepository({ client, cwd: site, options: { repo: 'a b' }, log: () => {} }))
            .rejects.toMatchObject({ code: 'invalid_name' })
        const folder = path.join(path.dirname(site), 'My Site')
        await fs.mkdir(folder)
        await expect(ensureRepository({ client, cwd: folder, log: () => {} }))
            .rejects.toMatchObject({ code: 'invalid_name' })
    })
})

describe('renderPublishConfig', () => {
    it('renders a new file, and is what writePublishConfig writes', async () => {
        expect(renderPublishConfig({ repository: 'octo/site' })).toBe('repository: octo/site\n')
        const site = await fs.mkdtemp(path.join(os.tmpdir(), 'nera-repo-cfg-'))
        try {
            const updates = { target: 'netlify', repository: 'octo/site', netlify: { site_id: 'abc' } }
            await writePublishConfig(updates, site)
            expect(await fs.readFile(path.join(site, PUBLISH_CONFIG), 'utf-8')).toBe(renderPublishConfig(updates))
        } finally {
            await fs.rm(site, { recursive: true, force: true })
        }
    })

    it('keeps comments, unknown keys and the nesting indent of the text it is given', () => {
        const text = '# mine\ncustom: kept\nnetlify:\n    site_id: old # the site\n    other: x\n'
        expect(renderPublishConfig({ netlify: { site_id: 'new' }, target: 'netlify' }, text))
            .toBe('# mine\ncustom: kept\nnetlify:\n    site_id: new # the site\n    other: x\ntarget: netlify\n')
    })

    it('keeps the line endings of a CRLF text, deciding by its first line break', () => {
        const updates = { netlify: { site_id: 'new' }, target: 'netlify' }
        const text = '# mine\r\nrepository: octo/site\r\nnetlify:\r\n    site_id: old\r\n'
        expect(renderPublishConfig(updates, text))
            .toBe('# mine\r\nrepository: octo/site\r\nnetlify:\r\n    site_id: new\r\ntarget: netlify\r\n')
        expect(renderPublishConfig({ target: 'netlify' }, 'repository: octo/site\r\ncustom: kept\n'))
            .toBe('repository: octo/site\r\ncustom: kept\r\ntarget: netlify\r\n')
        // LF, a single line without a break and a mixed text that starts with LF stay LF.
        expect(renderPublishConfig({ target: 'netlify' }, 'repository: octo/site\n'))
            .toBe('repository: octo/site\ntarget: netlify\n')
        expect(renderPublishConfig({ target: 'netlify' }, 'repository: octo/site'))
            .toBe('repository: octo/site\ntarget: netlify\n')
        expect(renderPublishConfig({ target: 'netlify' }, 'repository: octo/site\ncustom: kept\r\n'))
            .toBe('repository: octo/site\ncustom: kept\ntarget: netlify\n')
    })

    it('throws for a text that is no publish config and for a key it does not take', () => {
        expect(() => renderPublishConfig({ target: 'x' }, 'a: [')).toThrow(/config.publish\.yaml is not valid YAML/)
        expect(() => renderPublishConfig({ target: 'x' }, '- a\n')).toThrow('must be a mapping of keys to values')
        expect(() => renderPublishConfig({ nope: 'x' })).toThrow(TypeError)
        expect(() => renderPublishConfig({ repository: 'site' })).toThrow('"repository" must be owner/name')
    })
})

describe('repository names in config/publish.yaml', () => {
    it('validates GitHub repository names', () => {
        for (const name of ['site', 'my-site', 'my_site', 'site.v2', '.github', 'x'.repeat(100)]) {
            expect(isValidRepoName(name)).toBe(true)
        }
        for (const name of ['', '.', '..', 'a b', 'a/b', 'site.git', 'SITE.GIT', 'x'.repeat(101), undefined]) {
            expect(isValidRepoName(name)).toBe(false)
        }
    })

    it('splits owner/name and refuses anything else', () => {
        expect(parseRepository('octo/site')).toEqual({ owner: 'octo', name: 'site' })
        for (const value of ['site', 'octo/site/x', '/site', 'octo/', 'octo/a b', '-octo/site']) {
            expect(() => parseRepository(value)).toThrow('"repository" must be owner/name')
        }
    })

    it('reading or writing a malformed repository fails naming the file', async () => {
        const site = await fs.mkdtemp(path.join(os.tmpdir(), 'nera-repo-cfg-'))
        try {
            await expect(writePublishConfig({ repository: 'site' }, site)).rejects.toThrow('config/publish.yaml: "repository" must be owner/name')
            await fs.mkdir(path.join(site, 'config'))
            await fs.writeFile(path.join(site, 'config', 'publish.yaml'), 'repository: just-a-name\n')
            await expect(readPublishConfig(site)).rejects.toThrow('config/publish.yaml: "repository" must be owner/name')
        } finally {
            await fs.rm(site, { recursive: true, force: true })
        }
    })
})
