import fs from 'node:fs/promises'
import path from 'node:path'
import { withLineEndingsOf } from '@nera-static/plugin-utils/text'
import { normalizeBasePath } from '@nera-static/plugin-utils/urls'
import { isPlainObject } from '@nera-static/plugin-utils/values'
import { parseDocument } from 'yaml'
import { checkDns, movedDomainNote, reportDns } from './dns.js'
import { GitHubError, clientOf } from './github.js'
import { PRIVATE_NOTE } from './repository.js'
import { BUILD_OUTPUT } from './workflow.js'

// The GitHub Pages target of `nera publish`: the site is built and deployed
// by the generated Actions workflow, so Pages runs with the `workflow` build
// type. Every call goes through the host context's github.js client, so tests
// stub its fetch and use no network.

export const BUILD_TYPE = 'workflow'
export const APP_CONFIG = path.join('config', 'app.yaml')

// What GitHub says when the account's plan has no Pages for a private
// repository. The exact wording is unverified, so a refusal counts as this
// only when the repository is private, the status is 403 or 422 and the
// message names the plan; any other error goes through unchanged.
const PLAN_REFUSAL = /\bplan\b|upgrade/i
const PLAN_STATUSES = [403, 422]

// GitHub Pages' addresses for a custom apex domain (GitHub's docs, "Managing
// a custom domain for your GitHub Pages site"); the AAAA ones are optional.
export const PAGES_A = ['185.199.108.153', '185.199.109.153', '185.199.110.153', '185.199.111.153']
export const PAGES_AAAA = ['2606:50c0:8000::153', '2606:50c0:8001::153', '2606:50c0:8002::153', '2606:50c0:8003::153']

// The `https_certificate.state` of a Pages site whose certificate GitHub has
// issued, so HTTPS can be enforced; the states before it are pending ones.
const CERTIFICATE_READY = 'approved'
// What GitHub answers a request to enforce HTTPS while the certificate is
// still pending: a refusal that a later run gets past, not a failure.
const HTTPS_NOT_YET = [404, 422]

const pagesPath = (repository) => `/repos/${repository.owner}/${repository.name}/pages`

// The repository's Pages site as GitHub has it, or null when GitHub answers
// 404 (Pages is not enabled). By status, not by class, so the client a caller
// of enablePages brings is read the same way.
async function fetchPages(client, repository) {
    try {
        return await client.get(pagesPath(repository))
    } catch (err) {
        if (err?.status === 404) return null
        throw err
    }
}

// The `code` of the error for a private repository whose plan has no Pages.
export const PAGES_PRIVATE_PLAN = 'pages_private_plan'

// `err` as the error to show: GitHub's refusal to enable Pages on a private
// repository becomes PRIVATE_NOTE, with the code PAGES_PRIVATE_PLAN and
// GitHub's error as `cause`; anything else is returned as it is.
function explainRefusal(err, repository) {
    if (repository.private
        && PLAN_STATUSES.includes(err?.status)
        && PLAN_REFUSAL.test(err.message)) {
        return Object.assign(
            new Error(
                `GitHub Pages cannot be switched on for the private repository ${repository.repository}. ` +
                    PRIVATE_NOTE,
                { cause: err },
            ),
            { code: PAGES_PRIVATE_PLAN },
        )
    }
    return err
}

// The `base_path` a site served at `htmlUrl` needs: the URL's path
// without its trailing slash (`https://octo.github.io/site/` → `/site`), or ''
// when the site is served from the root (`user.github.io`, a custom domain).
export function basePathOf(htmlUrl) {
    return new URL(htmlUrl).pathname.replace(/\/+$/, '')
}

// The config/app.yaml `text` with `base_path` saying `basePath` (as
// basePathOf gives it): set when there is one, the key removed when it is ''.
// Returns `text` itself when it already means the same; otherwise comments,
// the other keys and the line endings of `text` are kept. Pure: reads and
// writes no file. Throws, naming the file, when `text` is not valid YAML or
// not a mapping; a `basePath` that is not a string is a TypeError, never a
// `base_path: null` in the file.
export function appConfigWithBasePath(text, basePath) {
    if (typeof basePath !== 'string') {
        throw new TypeError('appConfigWithBasePath needs the base path as a string, as enablePages resolves it')
    }
    const doc = parseDocument(text)
    if (doc.errors.length > 0) {
        throw new Error(`${APP_CONFIG} is not valid YAML: ${doc.errors[0].message}`)
    }
    const value = doc.toJS()
    if (!isPlainObject(value)) {
        throw new Error(`${APP_CONFIG} must be a mapping of keys to values`)
    }
    if (basePath === '') {
        // A root-served site has no base_path; a blank or `/` one is removed too.
        if (!doc.has('base_path')) return text
        doc.delete('base_path')
    } else {
        // Compared as core reads it, so `site/` counts as `/site`; a value
        // that is not text reads as '', which never equals a set basePath.
        if (normalizeBasePath(value.base_path) === basePath) return text
        doc.set('base_path', basePath)
    }
    // Keep the rest of the user's file as written: its nesting indent, long
    // lines unfolded, flow collections unpadded.
    const indent = /^( +)[^\s#-]/m.exec(text)?.[1].length ?? 2
    return withLineEndingsOf(text, doc.toString({ indent, lineWidth: 0, flowCollectionPadding: false }))
}

// Make `base_path` in the site's config/app.yaml say `basePath`
// (appConfigWithBasePath). The file is left untouched when it already means
// the same. Resolves true when the file changed. Throws, naming the file,
// when it is missing, not valid YAML or not a mapping.
export async function writeBasePath(cwd, basePath) {
    const file = path.join(cwd, APP_CONFIG)
    let text
    try {
        text = await fs.readFile(file, 'utf-8')
    } catch (err) {
        if (err.code === 'ENOENT') throw new Error(`${APP_CONFIG} is missing; nera publish needs the site's config to set base_path.`, { cause: err })
        throw err
    }
    const next = appConfigWithBasePath(text, basePath)
    if (next === text) return false
    await fs.writeFile(file, next)
    return true
}

// The address GitHub reports for the Pages `site`; throws when it has none.
function addressOf(site) {
    if (!site?.html_url) throw new Error('GitHub reported no address for the GitHub Pages site, so base_path cannot be set.')
    return site.html_url
}

// Point `base_path` at where Pages serves `site`, with a log line when it
// changes.
async function followPagesAddress(site, { cwd, log }) {
    const htmlUrl = addressOf(site)
    const basePath = basePathOf(htmlUrl)
    if (!(await writeBasePath(cwd, basePath))) return
    log(basePath === ''
        ? `Removed base_path from ${APP_CONFIG}: ${htmlUrl} serves the site from the root.`
        : `Set base_path to ${basePath} in ${APP_CONFIG}: ${htmlUrl} serves the site below ${basePath}.`)
}

// Enable Pages with the workflow build type, or reuse the site GitHub already
// has (switchOnPages). `--domain`
// (`options.domain`) becomes the site's custom domain. Then `base_path` in
// config/app.yaml follows the site's address, before the first push commits
// it, and when the site has a custom domain its DNS is checked and reported
// and HTTPS enforced once GitHub has its certificate. Resolves
// the Pages site as GitHub describes it (`html_url`, `build_type`, `cname`,
// …). `resolver` stands in for the node:dns/promises Resolver of the DNS
// check, for tests.
async function setUp({
    client,
    repository,
    options = {},
    cwd = process.cwd(),
    log = (line) => console.log(line),
    resolver,
}) {
    let site = await switchOnPages({ client, repository, log })
    if (options.domain && options.domain !== site.cname?.toLowerCase()) {
        site = await setDomain({ client, repository, site, domain: options.domain, log })
    }
    await followPagesAddress(site, { cwd, log })
    if (site.cname) {
        const dns = await checkDns({ domain: site.cname.toLowerCase(), service: pagesDns(repository.owner), resolver })
        reportDns(dns, log)
        site = await enforceHttps({ client, repository, site, log })
    }
    return site
}

// Switch on "Enforce HTTPS" for the Pages site's custom domain once GitHub has
// issued its certificate; until then log that a later run does it. Never
// waits and never fails the publish over a pending certificate. The PUT
// carries `https_enforced` alone, so the custom domain stays. Resolves `site`,
// marked enforced when it now is.
async function enforceHttps({ client, repository, site, log }) {
    if (site.https_enforced) return site
    const domain = site.cname.toLowerCase()
    const later =
        `HTTPS is not enforced for ${domain} yet: GitHub issues its certificate once the DNS records point ` +
        'to GitHub Pages, and running nera publish again then switches HTTPS on.'
    // A site whose domain was just set is GitHub's to certify: it has no
    // certificate yet (setDomain reports none).
    if (site.https_certificate?.state !== CERTIFICATE_READY) {
        log(later)
        return site
    }
    try {
        await client.put(pagesPath(repository), { https_enforced: true })
    } catch (err) {
        if (err instanceof GitHubError && HTTPS_NOT_YET.includes(err.status)) {
            log(later)
            return site
        }
        throw err
    }
    log(`HTTPS is now enforced for ${domain}: GitHub has its certificate.`)
    return { ...site, https_enforced: true }
}

// Make `domain` the Pages site's custom domain (through the API, since
// GitHub ignores a CNAME file for a site an Actions workflow deploys).
// Resolves `site` as served from the domain's root, without the previous
// domain's certificate and HTTPS setting, since the new domain has neither
// yet; GitHub answers the PUT with no body, and reading the site back right
// away may still report the old address.
async function setDomain({ client, repository, site, domain, log }) {
    log(`Setting the custom domain ${domain} for GitHub Pages of ${repository.repository}…`)
    await client.put(pagesPath(repository), { cname: domain })
    const next = { ...site, cname: domain, html_url: `https://${domain}/` }
    delete next.https_certificate
    delete next.https_enforced
    return next
}

// The enabling half of setUp: enable Pages with the workflow build type, or
// reuse the site GitHub already has; one with the `legacy` (branch) build
// type is switched to `workflow`, since the generated workflow is the only
// deploy path. Resolves the Pages site as GitHub describes it, now on
// `workflow`.
async function switchOnPages({ client, repository, log }) {
    const existing = await fetchPages(client, repository)
    if (!existing) {
        log(`Switching on GitHub Pages for ${repository.repository}…`)
        try {
            return await client.post(pagesPath(repository), { build_type: BUILD_TYPE })
        } catch (err) {
            throw explainRefusal(err, repository)
        }
    }
    if (existing.build_type !== BUILD_TYPE) {
        log(
            `GitHub Pages of ${repository.repository} deployed from a branch; ` +
                'switching it to GitHub Actions, which the Nera workflow deploys with.',
        )
        await client.put(pagesPath(repository), { build_type: BUILD_TYPE })
        return { ...existing, build_type: BUILD_TYPE }
    }
    log(`GitHub Pages is already on for ${repository.repository}`)
    return existing
}

// Switch GitHub Pages on for `repository` the way `nera publish` does
// (switchOnPages), for a caller without a site folder: writes no file and
// sets no custom domain. Resolves `{ htmlUrl, basePath, buildType }`: the
// site's address, the `base_path` a site served there needs (basePathOf; ''
// at the root), for appConfigWithBasePath, and the build type, always
// BUILD_TYPE.
// - `client`: a github.js client acting with the user's token; without one
//   it is built from `token` (and `fetch`, default the global one)
// - `repository`: `{ owner, name, private }`, as createRepository resolves
//   it; `repository` (`owner/name`) is taken from the two when missing
// A private repository the account's plan has no Pages for rejects with the
// PRIVATE_NOTE error, whose `code` is PAGES_PRIVATE_PLAN; any other failure
// is the client's error.
export async function enablePages({
    client,
    token,
    fetch,
    repository,
    log = (line) => console.log(line),
} = {}) {
    if ([repository?.owner, repository?.name].some((part) => typeof part !== 'string' || part === '')) {
        throw new TypeError('enablePages needs the repository as { owner, name, private }, as createRepository resolves it')
    }
    const site = await switchOnPages({
        client: clientOf({ client, token, fetch }),
        repository: { ...repository, repository: repository.repository ?? `${repository.owner}/${repository.name}` },
        log,
    })
    const htmlUrl = addressOf(site)
    return { htmlUrl, basePath: basePathOf(htmlUrl), buildType: BUILD_TYPE }
}

// GitHub Pages as the DNS check (dns.js) expects it for the site of
// `owner`: a subdomain's CNAME names `<owner>.github.io`, an apex domain has
// GitHub's A records and, optionally, its AAAA ones.
export function pagesDns(owner) {
    return { name: 'GitHub Pages', cname: `${owner.toLowerCase()}.github.io`, a: PAGES_A, aaaa: PAGES_AAAA }
}

// The site's address as GitHub reports it: the Pages `html_url`.
async function liveUrl({ client, repository }) {
    const pages = await fetchPages(client, repository)
    if (!pages?.html_url) {
        throw new Error(`GitHub reports no GitHub Pages site for ${repository.repository}.`)
    }
    return pages.html_url
}

// The build job's upload step (GitHub #18): `public/` as the `github-pages`
// artifact deploy-pages deploys. It is uploaded in the build job, as GitHub's
// starter workflow does, because deploy-pages does not yet see an artifact
// uploaded earlier in its own job and fails.
const uploadStep = {
    uses: 'actions/upload-pages-artifact@v5',
    with: { path: BUILD_OUTPUT },
}

// The deploy job of the generated workflow: configure Pages and deploy
// the `github-pages` artifact the build job uploaded. `pages: write` and
// `id-token: write` are what deploy-pages needs; the `github-pages`
// environment shows the deployment's address on the run. Action majors follow
// nera-website's workflow.
function deployJob() {
    return {
        permissions: { pages: 'write', 'id-token': 'write' },
        job: {
            'runs-on': 'ubuntu-latest',
            environment: {
                name: 'github-pages',
                url: '${{ steps.deployment.outputs.page_url }}',
            },
            steps: [
                { name: 'Configure Pages', uses: 'actions/configure-pages@v6' },
                { name: 'Deploy to GitHub Pages', id: 'deployment', uses: 'actions/deploy-pages@v5' },
            ],
        },
    }
}

// What a move away from GitHub Pages leaves behind,
// from the host context alone, with no call to GitHub: the Pages site of the
// repository stays online until it is unpublished in the repository's
// settings, and a custom domain follows only its DNS records.
function leftBehind({ repository, options = {} }) {
    return [
        `The GitHub Pages site of ${repository.repository} is still online. To remove it, choose "Unpublish site" at https://github.com/${repository.owner}/${repository.name}/settings/pages`,
        movedDomainNote('GitHub Pages', options.domain),
    ]
}

export const githubPages = {
    id: 'github-pages',
    label: 'GitHub Pages',
    summary: 'free with your GitHub account; for a blog, portfolio or personal site, not for running a business',
    setUp,
    uploadStep,
    deployJob,
    liveUrl,
    leftBehind,
}
