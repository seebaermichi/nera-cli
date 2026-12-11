import path from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { GitHubError, clientOf } from './github.js'
import { openInBrowser } from './auth.js'
import {
    isValidRepoName,
    parseRepository,
    renderPublishConfig,
    writePublishConfig,
    PUBLISH_CONFIG,
    PUBLISH_CONFIG_PATH,
} from './site-config.js'

// The GitHub side of `nera publish` before the first push: the "Nera Static"
// app must be installed on the account, and the site needs a repository.
// `client` is a github.js client acting with the user's token, so tests stub
// its fetch and use no network.

export const APP_SLUG = 'nera-static'
export const INSTALL_PAGE = `https://github.com/apps/${APP_SLUG}/installations/new`

// How often and how long to wait for the user to install the app.
export const INSTALL_POLL_MS = 5_000
export const INSTALL_TIMEOUT_MS = 15 * 60_000
// The `kind` of the installation's action_required / action_done events.
export const GITHUB_APP_INSTALL = 'github_app_install'

// What the app may do, shown before the install page (the device-flow page
// lists no permissions; the install page does). The repository selection
// advice covers an account with no repository yet, whose "Only select
// repositories" list has nothing to pick: a repository Nera creates joins a
// "selected" installation by itself (permission test, 2026-10-20).
export const INSTALL_LINES = [
    'Nera Static is not installed on your GitHub account yet. Installed, it may:',
    '  - create repositories for your sites',
    '  - commit the site and its deploy workflow, and change repository settings (to switch on GitHub Pages)',
    '  - start and read GitHub Actions runs, and store the deploy secrets a host needs',
    'It acts only on the repositories you give it.',
    'On the install page choose "All repositories", or "Only select repositories" with any repository: the one Nera creates is added by itself. If you have no repository yet, choose "All repositories".',
]

// The note for a public repository; `nera publish` adds its flag.
const PUBLIC_NOTE = 'It is public: anyone can see the site\'s source.'
export const PRIVATE_NOTE = 'A private repository can be published with GitHub Pages only on a paid GitHub plan (Pro, Team or Enterprise); Netlify publishes it on the free plan.'

// Nera Static's installation among those the token can see, or null. With
// `login`, only the installation on that account counts: the repository is
// created there, and an organization's installation does not reach it.
async function findInstallation(client, login) {
    const data = await client.get('/user/installations?per_page=100')
    return (data?.installations ?? []).find((installation) =>
        installation.app_slug === APP_SLUG && (login === undefined || installation.account?.login === login)) ?? null
}

// The app's installation on the account `login` (the signed-in user; any
// account when it is not given). When there is none, say what the app may
// do, print the install page (and open it when `tty` is true), then poll
// every INSTALL_POLL_MS until it appears; give up after INSTALL_TIMEOUT_MS
// with the page in the message. Resolves the installation as GitHub lists it
// (`id`, `account`, `repository_selection`, …). `emit(event)` gets the
// machine-readable events, each right after its line: `{ event:
// 'action_required', action: { kind: 'github_app_install', url } }` once the
// install page is shown, `{ event: 'action_done', kind: 'github_app_install' }`
// once the installation appears; none when it is already there or on the
// timeout. A no-op by default.
export async function ensureInstallation({
    client,
    login,
    tty = Boolean(process.stdin.isTTY && process.stdout.isTTY),
    open = openInBrowser,
    sleep = setTimeout,
    now = Date.now,
    log = (line) => console.log(line),
    emit = () => {},
} = {}) {
    const existing = await findInstallation(client, login)
    if (existing) return existing

    for (const line of INSTALL_LINES) log(line)
    log(`Install it at ${INSTALL_PAGE}`)
    emit({ event: 'action_required', action: { kind: GITHUB_APP_INSTALL, url: INSTALL_PAGE } })
    if (tty) open(INSTALL_PAGE)
    log('Waiting for you to install Nera Static on GitHub…')

    const deadline = now() + INSTALL_TIMEOUT_MS
    for (;;) {
        await sleep(INSTALL_POLL_MS)
        const installation = await findInstallation(client, login)
        if (installation) {
            log(`Nera Static is installed on ${installation.account?.login ?? 'your account'}.`)
            emit({ event: 'action_done', kind: GITHUB_APP_INSTALL })
            return installation
        }
        if (now() >= deadline) {
            throw new Error(
                `Nera Static was not installed within ${INSTALL_TIMEOUT_MS / 60_000} minutes. ` +
                    `Install it at ${INSTALL_PAGE}, then run nera publish again.`,
            )
        }
    }
}

// What ensureRepository resolves (and createRepository, with the publish
// config on top), from GitHub's repository object.
const summarize = (repo, created) => ({
    repository: repo.full_name,
    owner: repo.owner?.login,
    name: repo.name,
    private: Boolean(repo.private),
    defaultBranch: repo.default_branch,
    htmlUrl: repo.html_url,
    created,
})

// `name` with every run of characters GitHub refuses turned into one dash;
// the suggestion in the error for a name that is not valid ("my-site" when
// nothing valid is left, e.g. for ".." or a name that is no text).
const suggestName = (name) => {
    const suggestion = String(name ?? '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').replace(/\.git$/i, '').slice(0, 100)
    return isValidRepoName(suggestion) ? suggestion : 'my-site'
}

// An Error with a machine-readable `code`, so a caller can tell the cases
// apart without matching the message.
const coded = (code, message, options) => Object.assign(new Error(message, options), { code })

// The error for a repository name GitHub refuses; `flag` precedes the
// suggestion (`--repo ` for `nera publish`).
const invalidName = (name, flag = '') => coded(
    'invalid_name',
    `"${name}" is not a valid GitHub repository name: ` +
        `use letters, digits, ".", "-" and "_" (at most 100), e.g. ${flag}${suggestName(name)}`,
)

// The repository name to create: `--repo`, else the name part of the
// config's repository, else the site folder's name. Throws before any GitHub
// call when it breaks GitHub's naming rules.
function nameToCreate({ cwd, options, configured }) {
    if (options.repo !== undefined) {
        if (!isValidRepoName(options.repo)) throw invalidName(options.repo, '--repo ')
        return options.repo
    }
    if (configured) return configured.name
    const folder = path.basename(path.resolve(cwd))
    if (!isValidRepoName(folder)) {
        throw coded(
            'invalid_name',
            `The folder name "${folder}" is not a valid GitHub repository name. ` +
                `Name the repository with --repo, e.g. --repo ${suggestName(folder)}`,
        )
    }
    return folder
}

// The error for a repository on the account that Nera Static cannot use:
// GitHub hides it from the installation (404, then 422 "already exists" on
// create) or lists it without push permission.
const unreachable = (name) => new Error(`Your repository ${name} exists, but Nera Static cannot reach it. Add it to the app's installation at https://github.com/settings/installations, or choose another name with --repo <name>.`)

// The configured repository as GitHub has it, or null when GitHub answers
// 404 (deleted, renamed away or no longer reachable by the app).
async function fetchRepository(client, { owner, name }) {
    try {
        return await client.get(`/repos/${owner}/${name}`)
    } catch (err) {
        if (err instanceof GitHubError && err.status === 404) return null
        throw err
    }
}

// Create the repository `name` on the account the token belongs to, with
// `auto_init` (so the first push can lease the auto-init commit's sha),
// public unless `private`. Writes no file: resolves ensureRepository's
// summary (`created: true`) plus `publishConfig: { path, content }`, the
// config/publish.yaml of a site that has none yet, with `path` relative to
// the site's root (`/` on every OS).
// - `client`: a github.js client acting with the user's token; without one
//   it is built from `token` (and `fetch`, default the global one)
// - `publicNote`: the line logged for a public repository
// Errors carry a `code`: `invalid_name` (thrown before any GitHub call),
// `name_taken` (the account has a repository of that name, or one the app
// cannot see) and `not_permitted` (GitHub answered 403, other than for a
// rate limit: the app is not installed on the account or may not create
// repositories there); the last two keep GitHub's error as `cause`. Any
// other failure is the client's error (a GitHubError from github.js).
export async function createRepository({
    client,
    token,
    fetch,
    name,
    private: isPrivate = false,
    publicNote = PUBLIC_NOTE,
    log = (line) => console.log(line),
} = {}) {
    if (!isValidRepoName(name)) throw invalidName(name)
    const github = clientOf({ client, token, fetch })

    log(`Creating the ${isPrivate ? 'private' : 'public'} repository ${name} on GitHub…`)
    log(isPrivate ? PRIVATE_NOTE : publicNote)

    let repo
    try {
        repo = await github.post('/user/repos', { name, private: Boolean(isPrivate), auto_init: true })
    } catch (err) {
        // By status, not by class, so a caller's own client is told apart
        // the same way.
        if (err?.status === 422 && /already exists/i.test(err.message)) {
            throw coded(
                'name_taken',
                `You already have a repository named ${name} on GitHub. Choose another name with --repo <name>.`,
                { cause: err },
            )
        }
        // GitHub answers 403 for a rate limit too, which no install cures.
        if (err?.status === 403 && !/rate limit/i.test(err.message)) {
            throw coded(
                'not_permitted',
                `GitHub did not let Nera Static create the repository ${name} (${err.message}). ` +
                    `Install Nera Static on the account, or check what it may do there, at ${INSTALL_PAGE}`,
                { cause: err },
            )
        }
        throw err
    }

    return {
        ...summarize(repo, true),
        publishConfig: {
            path: PUBLISH_CONFIG_PATH,
            content: renderPublishConfig({ repository: repo.full_name }),
        },
    }
}

// The site's GitHub repository. The one in config/publish.yaml is reused
// while GitHub still has it (unless `--repo` names another); otherwise a new
// one is created (createRepository) and recorded in config/publish.yaml,
// whose other keys and comments are kept. A reused one GitHub reports with
// `permissions.push: false` is an error, nothing is created (a missing
// `permissions` field counts as pushable). A name already taken on the
// account is an error with a --repo hint. Resolves `{ repository, owner, name, private,
// defaultBranch, htmlUrl, created }`.
// - `client`: a github.js client acting with the user's token
// - `options`: the parsed `nera publish` flags (`repo`, `private`)
// - `config`: the site's publish config (site-config.js)
export async function ensureRepository({
    client,
    cwd = process.cwd(),
    options = {},
    config = {},
    log = (line) => console.log(line),
} = {}) {
    const configured = config.repository ? parseRepository(config.repository) : null
    const reuse = configured && (options.repo === undefined || options.repo === configured.name)
    const name = nameToCreate({ cwd, options, configured: reuse ? configured : null })

    if (reuse) {
        const repo = await fetchRepository(client, configured)
        if (repo) {
            if (repo.permissions?.push === false) throw unreachable(repo.name)
            log(`Publishing to the repository ${repo.full_name}`)
            return summarize(repo, false)
        }
        log(`GitHub has no repository ${config.repository} any more (it was deleted or renamed); creating a new one.`)
    }
    // Only reached on reuse when GitHub answered 404 for the configured one.
    const configuredMissing = Boolean(reuse)

    let created
    try {
        created = await createRepository({
            client,
            name,
            private: options.private,
            publicNote: `${PUBLIC_NOTE} Use --private for a private repository.`,
            log,
        })
    } catch (err) {
        // GitHub answers 404 for a repository the installation does not
        // include, so the "deleted" one above may still be there.
        if (err.code === 'name_taken' && configuredMissing) throw unreachable(name)
        throw err
    }

    // The file may exist (a target, a comment), so the key is set in it
    // rather than the file replaced by `publishConfig.content`.
    const summary = { ...created }
    delete summary.publishConfig
    await writePublishConfig({ repository: summary.repository }, cwd)
    log(`Created ${summary.htmlUrl} and recorded it in ${PUBLISH_CONFIG}`)
    return summary
}
