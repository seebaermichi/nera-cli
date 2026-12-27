// The public API of @nera-static/nera, for programs that drive Nera without
// spawning the `nera` bin, such as @nera-static/mcp. It covers the catalogs,
// site creation (as a folder, createSite, or as a set of files, siteFiles)
// and the checks of the validator (the sources, the built output and, over
// the network, its links to other sites); build, dev, serve and publish
// stay `nera` child processes, because the engine and every plugin read
// process.cwd() and log to stdout. The pieces of publish in the API are the
// ones a tool without a site folder needs to do the same through the GitHub
// API: creating the repository (createRepository), the deploy workflow, text
// and path, so it can commit the same `.github/workflows/deploy.yml` and
// find its runs, switching GitHub Pages on (enablePages), and the base_path
// that goes with the site's address (basePathOf, appConfigWithBasePath).
//
// Nothing here writes to stdout or reads stdin, so a caller whose stdout is a
// protocol channel (an MCP server over stdio) can import it as is. Heavy
// dependencies (vite, chokidar) are not loaded by this module.
import { validateSite, validateOutput, checkExternalLinks } from '@nera-static/validate'
import { createSite as createSiteWithOptions } from './scaffold.js'
import { siteFiles as siteFilesWithOptions } from './site-files.js'
import { addPlugin as addPluginWithOptions } from './plugin.js'
import { pluginFiles as pluginFilesWithOptions } from './plugin-files.js'
import { STDIO_OFF_STDOUT } from './npm.js'
import { createRegistry } from './publish/targets.js'
import { renderWorkflow } from './publish/workflow.js'
import { createRepository as createRepositoryWithOptions } from './publish/repository.js'
import { enablePages as enablePagesWithOptions } from './publish/pages.js'

export { listCatalog, CatalogError } from './catalog.js'
export { listStarters } from './starter.js'
export { BUNDLED_STARTERS } from './starters.js'
export { hasErrors } from '@nera-static/validate'
/**
 * basePathOf(htmlUrl): the `base_path` (config/app.yaml) a site served at
 * `htmlUrl` needs, as `nera publish` sets it for GitHub Pages — the URL's
 * path without its trailing slash (`https://octo.github.io/site/` →
 * `/site`), or '' when the site is served from the root (`user.github.io`,
 * a custom domain).
 */
export { basePathOf } from './publish/pages.js'
/**
 * appConfigWithBasePath(appYamlText, basePath): the text of a site's
 * `config/app.yaml` with `base_path` saying `basePath`, as `nera publish`
 * writes it — the key set (or replaced) when there is a base path, removed
 * when it is '' (a site served from the root). `basePath` is what
 * `enablePages` resolves or `basePathOf` returns. Comments, the other keys,
 * the file's indent and its line endings (CRLF stays CRLF, decided by the
 * first line break) are kept, and a text that already means the same
 * comes back unchanged (the very string, so `result === appYamlText` says
 * nothing is to be committed). Reads and writes no file. Throws an `Error`
 * naming `config/app.yaml` when the text is not valid YAML or not a mapping,
 * and a `TypeError` when `basePath` is not a string.
 */
export { appConfigWithBasePath } from './publish/pages.js'
/**
 * DEPLOY_WORKFLOW_PATH: where `nera publish` writes the deploy workflow,
 * relative to the site's root, with `/` on every OS
 * (`.github/workflows/deploy.yml`), the path the GitHub Actions API reports
 * for the workflow's runs.
 */
export { WORKFLOW_PATH as DEPLOY_WORKFLOW_PATH } from './publish/status.js'
/**
 * validateProjectName(projectName): the check `createSite` and `nera new`
 * run on the project name (the new folder and package name) before anything
 * is written, on its own, so a caller can refuse a name up front without
 * matching an error message. Returns the name unchanged when it is valid —
 * letters, digits, dots, dashes and underscores, starting with a letter or
 * digit — and throws an `Error` otherwise. `.`, which `createSite` takes as
 * "scaffold into `cwd`", is not a project name and throws here.
 */
export { validateProjectName } from './scaffold.js'
/**
 * isValidRepoName(name): whether `name` is a name GitHub takes for a
 * repository, the check `createRepository` and `nera publish --repo` run
 * before any request, on its own, so a caller can refuse a name up front
 * without matching an error message. True for letters, digits, `.`, `-` and
 * `_`, at most 100 characters, neither `.` nor `..` and not ending in `.git`
 * (in any case); false for anything else, also for a value that is no
 * string. Never throws.
 */
export { isValidRepoName } from './publish/site-config.js'
/**
 * GITHUB_APP_INSTALL_PAGE: the page where a user installs the "Nera Static"
 * GitHub App on their account, or changes what it may do there
 * (`https://github.com/apps/nera-static/installations/new`) — the address
 * `nera publish` opens, and the one `createRepository`'s `not_permitted`
 * error names, for a caller that words that error itself.
 */
export { INSTALL_PAGE as GITHUB_APP_INSTALL_PAGE } from './publish/repository.js'

const logToStderr = (line) => process.stderr.write(`${line}\n`)

/**
 * Create a Nera site, the same way `nera new` does, without a prompt.
 *
 * No child blocks the event loop: the starter download (`npm pack`, `tar`)
 * and `npm install` run asynchronously. With a `theme` from npm, the install
 * names the theme package, so npm replaces its `latest` placeholder with a
 * caret range.
 *
 * @param {string} projectName the new folder under `cwd`, or `.` to scaffold
 *     into `cwd` itself (which must be empty)
 * @param {{ cwd?: string, starter?: string, variant?: string,
 *     chooseVariant?: (choice: { label: string, variants: object[],
 *     default: string }) => string|Promise<string>, theme?: string,
 *     name?: string, lang?: string, install?: boolean,
 *     log?: (line: string) => void, env?: NodeJS.ProcessEnv,
 *     signal?: AbortSignal }} [options]
 *     `starter` and `theme` exclude each other; `variant` picks one of the
 *     starter's variants by id (it needs `starter`; without it a starter with
 *     variants gives its `default`); `chooseVariant` is for interactive
 *     callers and never needed: called only when the starter has variants
 *     and no `variant` is given, it returns the chosen id, and an error it
 *     throws aborts before anything is written; `install` (default true) runs
 *     `npm install`; `log` receives every progress line (default: stderr);
 *     `env` (default process.env) is the environment of every child
 *     (`npm --version`, `npm pack`, `tar`, `npm install`); `signal` kills the
 *     running child and rejects with `signal.reason` — a new folder is then
 *     removed, while for `.` nothing is removed and the error names what was
 *     written. A failed install, without an abort, keeps the folder.
 * @returns {Promise<{ dir: string, firstSteps: string|null }>} the site's
 *     folder and the `## First steps` section of the starter's README
 */
export function createSite(projectName, options = {}) {
    return createSiteWithOptions(projectName, {
        ...options,
        stdio: options.stdio ?? STDIO_OFF_STDOUT,
        log: options.log ?? logToStderr,
    })
}

/**
 * A new Nera site as a set of files, for a caller that has no site folder:
 * a hosted tool that commits the files through an API. The set is what
 * `createSite(projectName, { install: false })` writes — the merged
 * `package.json`, `AGENTS.md`, `CLAUDE.md`, both skill folders, `.gitignore`,
 * the starter's pages, config, theme and assets — plus, by default, the
 * `package-lock.json` that `npm ci` in the deploy workflow needs.
 *
 * The site is built in a folder of its own under the OS temp folder, which
 * is removed before the promise settles, also after an error or an abort;
 * nothing else is written to disk. With `lockfile`, npm resolves the
 * dependencies from the registry (`npm install --package-lock-only
 * --ignore-scripts --no-audit --no-fund`): nothing is installed and no
 * package script runs. npm's output is not shown; when it fails, the
 * rejection's message carries what npm printed (with `lockfileTimeout`, only
 * the reason).
 *
 * `lockfileTimeout`, `isolateNpm` and `copyStarter` are for a server that
 * builds sites for others. Each works on its own, and all are off by default.
 * None of them is a sandbox, and none checks where the starter's own
 * dependencies point (`file:`, git, a URL).
 *
 * @param {string} projectName the site's package name, checked by
 *     `validateProjectName` (`.` is refused: there is no folder to take a
 *     name from)
 * @param {{ starter?: string, variant?: string, name?: string, lang?: string,
 *     lockfile?: boolean, lockfileTimeout?: number, isolateNpm?: boolean,
 *     copyStarter?: boolean, log?: (line: string) => void,
 *     env?: NodeJS.ProcessEnv, signal?: AbortSignal }} [options]
 *     `starter`, `variant`, `name` and `lang` as for `createSite` (a starter
 *     with variants gives its `default` without `variant`; a local starter
 *     path is relative to `process.cwd()` and read from this machine, so a
 *     hosted caller checks a `starter` it got from a user before passing it
 *     on); `theme` is refused, because a
 *     theme's `latest` placeholder is only replaced by a real install;
 *     `lockfile` (default true) adds `package-lock.json`, and needs npm 10.9
 *     or later and the registry; `lockfileTimeout` (milliseconds, a whole
 *     number from 1 to 2147483647, else a `TypeError`) limits the lockfile
 *     step alone; the npm version check and a starter download are bounded by
 *     `signal`. Past it, npm is killed and the promise rejects with the
 *     `code` `registry_timeout`; npm failing in that step rejects with
 *     `registry_failed`, npm's reason in the message (at most 300 characters)
 *     and the child's error as `cause`. It also puts every child in a process
 *     group of its own, so that the timeout and `signal` end what the child
 *     started too; `isolateNpm` gives every npm call an environment of only
 *     `PATH`, the registry (`npm_config_registry` of `env`) and npm's own
 *     settings, no user, global or project `.npmrc`, and a cache in the temp
 *     folder. Proxy and certificate variables are dropped too, and a GitHub
 *     starter may still use git and the account's SSH keys; `copyStarter`
 *     reads a local starter from a copy in the temp folder, made without its
 *     `node_modules` and symlinks; `log` receives every progress line (default:
 *     stderr), without `createSite`'s closing ones about the site's folder
 *     (`✅ Done!`, the first steps, `👉 Next steps`); `env` (default
 *     process.env) is the environment of every child (`npm --version`,
 *     `npm pack`, `tar`, `npm install`), unless `isolateNpm` replaces it;
 *     `signal` kills the running child and rejects with `signal.reason`.
 * @returns {Promise<{ files: Array<{ path: string, content: Buffer }>,
 *     firstSteps: string|null }>} every file of the site, `path` relative to
 *     its root with `/` on every OS and `content` its bytes (encode as the
 *     destination needs, e.g. `content.toString('base64')`), in a stable
 *     order; and the `## First steps` section of the starter's README
 */
export function siteFiles(projectName, options = {}) {
    return siteFilesWithOptions(projectName, {
        ...options,
        log: options.log ?? logToStderr,
    })
}

/**
 * Add an official plugin to a site, the same way `nera add` does: install
 * `@nera-static/plugin-<name>`, copy its default `config/<name>.yaml` when
 * the site has none (an existing file is never touched), and run its
 * `publish-template.js` bin when it ships one.
 *
 * The spec and the folder are checked before npm runs: only an official
 * plugin (no other scope, version, path or `plugin-utils`) and only a site
 * that depends on @nera-static/nera.
 *
 * @param {string} spec `<name>`, `plugin-<name>` or `@nera-static/plugin-<name>`
 * @param {{ cwd?: string, log?: (line: string) => void,
 *     env?: NodeJS.ProcessEnv, signal?: AbortSignal }} [options]
 *     `cwd` (default process.cwd()) is the site's folder; `log` receives every
 *     progress line (default: stderr); npm's and the template bin's output go
 *     to stderr with stdin closed; `env` (default process.env) is the
 *     environment of both children; `signal` kills the running child and
 *     rejects with `signal.reason`
 * @returns {Promise<{ plugin: string, config: { file: string,
 *     status: 'copied'|'kept'|'none' }, templates: 'published'|'none' }>}
 *     the package name, the site-relative config file and what happened to
 *     it, and whether templates were published
 */
export function addPlugin(spec, options = {}) {
    return addPluginWithOptions(spec, {
        ...options,
        stdio: options.stdio ?? STDIO_OFF_STDOUT,
        log: options.log ?? logToStderr,
    })
}

/**
 * The file changes `addPlugin` (`nera add`) would make to a site, for a
 * caller that has no site folder: a hosted tool that commits them through an
 * API. The site is given as the list of its file paths and a reader; the
 * result is the files that are new or change: `package.json` and
 * `package-lock.json` with the plugin added, its default `config/<name>.yaml`
 * when the site has none, and the templates its `publish-template.js` bin
 * would publish (every `.pug` under the package's `views/`, into
 * `<views>/vendor/plugin-<name>/` unless that folder exists).
 *
 * Every refusal comes before npm runs: a spec that is no official plugin, a
 * site that does not depend on @nera-static/nera, and a site whose
 * package.json or lockfile takes a package from anywhere but
 * https://registry.npmjs.org/ (git, URLs, `file:`, `link:`, workspaces).
 * Then, in a folder under the OS temp folder that is removed before the
 * promise settles (also after an error or an abort), npm resolves the plugin
 * into a copy of the site's package.json and lockfile (`npm install <pkg>
 * --package-lock-only --ignore-scripts --no-audit --no-fund`, without the
 * site's `.npmrc`) and downloads that version (`npm pack --ignore-scripts`,
 * unpacked with `tar`). Nothing is installed and no package code runs: no
 * script, no bin. Nothing else is written to disk.
 *
 * `lockfileTimeout` and `isolateNpm` are for a server that does this for
 * others, as for `siteFiles`: each works on its own, both are off by default,
 * and neither is a sandbox.
 *
 * @param {string} spec `<name>`, `plugin-<name>` or `@nera-static/plugin-<name>`
 * @param {{ paths: string[], read: (path: string) => string|Buffer|
 *     Promise<string|Buffer>, lockfileTimeout?: number,
 *     isolateNpm?: boolean, log?: (line: string) => void,
 *     env?: NodeJS.ProcessEnv, signal?: AbortSignal }} options
 *     `paths` is every file path of the site, relative to its root and
 *     `/`-separated, as GitHub's tree API lists them; `read(path)` returns a
 *     file's text and is asked only for `package.json`, `package-lock.json`
 *     and `config/app.yaml`; `lockfileTimeout` (milliseconds, a whole number
 *     from 1 to 2147483647, else a `TypeError`) limits the `npm install` step
 *     alone; the download is bounded by `signal`. Past it, npm is killed and
 *     the promise rejects with the `code` `registry_timeout`; npm failing in
 *     that step rejects with `registry_failed`, npm's reason in the message
 *     and the child's error as `cause`. It also puts every child in a process
 *     group of its own, so that the timeout and `signal` end what the child
 *     started too; `isolateNpm` gives both npm calls an environment of only
 *     `PATH`, the registry (`npm_config_registry` of `env`) and npm's own
 *     settings, no user, global or project `.npmrc`, and a cache in the temp
 *     folder. Everything else in `env` is dropped, also a proxy or git
 *     settings meant to restrict npm; `log` receives every progress line
 *     (default: stderr), npm's and tar's output is not shown (a failure's
 *     message carries it; with `lockfileTimeout`, only the reason); `env`
 *     (default process.env) is the environment of every child, unless
 *     `isolateNpm` replaces it; `signal` kills the running child and rejects
 *     with `signal.reason`.
 * @returns {Promise<{ plugin: string, version: string, config: {
 *     file: string, status: 'copied'|'kept'|'none' },
 *     templates: 'published'|'kept'|'none',
 *     files: Array<{ path: string, content: Buffer }> }>} the package name
 *     and the version npm resolved; the site-relative config file and
 *     whether it is copied, kept (the site has one) or none (the package
 *     ships none); whether the templates are published, kept (the site's
 *     vendor folder exists) or none (the package has no template bin); and
 *     the changed or new files, `path` relative to the site's root with `/`
 *     and `content` their bytes, in a stable order
 */
export function pluginFiles(spec, options = {}) {
    return pluginFilesWithOptions(spec, {
        ...options,
        log: options.log ?? logToStderr,
    })
}

/**
 * Create a GitHub repository for a site, the way `nera publish` does for a
 * site that has none: `POST /user/repos` on the account the token belongs
 * to, with `auto_init`, so the repository has a first commit on its default
 * branch that the site's files can be committed onto.
 *
 * Nothing is written to disk. `nera publish` records the repository in the
 * site's `config/publish.yaml`; here that file comes back as `publishConfig`,
 * for the caller to commit with the site's files.
 *
 * The token is a user access token of the "Nera Static" GitHub App
 * (https://github.com/apps/nera-static), which must be installed on the
 * account. A repository created this way joins an installation limited to
 * selected repositories by itself. The token is sent to api.github.com in the
 * Authorization header only, and is in no log line or error message.
 *
 * @param {{ client?: object, token?: string, fetch?: typeof fetch,
 *     name: string, private?: boolean, log?: (line: string) => void }} options
 *     `token` is the user's access token, `fetch` (default the global one)
 *     the function every request goes through; or `client`, an object with
 *     `post(path, body)` resolving GitHub's parsed JSON and rejecting with an
 *     error whose `status` is GitHub's HTTP status and whose `message` holds
 *     GitHub's reasons, in place of both; `name` is the
 *     repository's name: letters, digits, `.`, `-` and `_`, at most 100
 *     characters, not `.` or `..` and not ending in `.git`; `private`
 *     (default false) makes it private, which GitHub Pages serves only on a
 *     paid plan; `log` receives every progress line (default: stderr).
 * @returns {Promise<{ repository: string, owner: string, name: string,
 *     private: boolean, defaultBranch: string, htmlUrl: string,
 *     created: true, publishConfig: { path: string, content: string } }>}
 *     `repository` is `owner/name`; `publishConfig` is the site's
 *     `config/publish.yaml`, `path` relative to the site's root with `/` on
 *     every OS.
 * @throws {Error} with a `code`: `invalid_name` (before any request),
 *     `name_taken` (the account already has a repository of that name) or
 *     `not_permitted` (GitHub answered 403, other than for a rate limit: the
 *     app is not installed on the account or may not create repositories;
 *     the message names the install page). The last two carry GitHub's error
 *     as `cause`. Any other failure rejects with the error of the request,
 *     whose `status` is GitHub's HTTP status (0 when GitHub could not be
 *     reached).
 */
export function createRepository({ client, token, fetch, name, private: isPrivate, log = logToStderr } = {}) {
    return createRepositoryWithOptions({ client, token, fetch, name, private: isPrivate, log })
}

/**
 * Switch GitHub Pages on for a repository, the way `nera publish` does: with
 * the `workflow` build type, so the site is deployed by the workflow of
 * `renderDeployWorkflow()`. A repository without Pages gets it
 * (`POST /repos/{owner}/{name}/pages`), one whose Pages site already deploys
 * from a workflow is left as it is, and one that deployed from a branch is
 * switched over. Call it before the commit that puts the workflow on the
 * default branch, so the workflow's first run finds Pages on.
 *
 * Nothing is written to disk and no custom domain is set. `nera publish`
 * writes the site's `base_path` into `config/app.yaml`; here it comes back as
 * `basePath`, for `appConfigWithBasePath` and the caller's commit.
 *
 * The token is as for `createRepository`, and is in no log line or error
 * message.
 *
 * @param {{ client?: object, token?: string, fetch?: typeof fetch,
 *     repository: { owner: string, name: string, private?: boolean },
 *     log?: (line: string) => void }} options
 *     `token` and `fetch` as for `createRepository`; or `client` in place of
 *     both, an object with `get(path)`, `post(path, body)` and
 *     `put(path, body)` resolving GitHub's parsed JSON and rejecting with an
 *     error whose `status` is GitHub's HTTP status and whose `message` holds
 *     GitHub's reasons; `repository` is what `createRepository` resolves
 *     (`private` tells the plan refusal below apart; a missing `owner` or
 *     `name` throws a `TypeError` before any request); `log` receives every
 *     progress line (default: stderr).
 * @returns {Promise<{ htmlUrl: string, basePath: string,
 *     buildType: 'workflow' }>} `htmlUrl` is the address GitHub serves the
 *     site at (`https://octo.github.io/site/`); `basePath` the `base_path`
 *     such a site needs (`/site`, or '' for a site at the root).
 * @throws {Error} with the `code` `pages_private_plan` when the repository
 *     is private and the account's plan has no GitHub Pages for private
 *     repositories (GitHub's error as `cause`). Any other failure rejects
 *     with the error of the request, whose `status` is GitHub's HTTP status
 *     (0 when GitHub could not be reached).
 */
export function enablePages({ client, token, fetch, repository, log = logToStderr } = {}) {
    return enablePagesWithOptions({ client, token, fetch, repository, log })
}

/**
 * Validate a site's sources, like `nera validate`.
 *
 * @param {{ cwd?: string }} [options] the site's folder (default process.cwd())
 * @returns {Array<{ file: string, line: number|null, severity: string,
 *     rule: string, message: string }>} the validator's records
 */
export function validate({ cwd = process.cwd() } = {}) {
    return validateSite({ cwd })
}

/**
 * Check a site's built output in public/, like `nera check`. Throws when
 * there is no build yet ("run `nera build` first").
 *
 * @param {{ cwd?: string }} [options] the site's folder (default process.cwd())
 * @returns {Array<{ file: string, line: number|null, severity: string,
 *     rule: string, message: string }>} the validator's records
 */
export function check({ cwd = process.cwd() } = {}) {
    return validateOutput({ cwd })
}

/**
 * Check where a site's built output links to on other sites, like the second
 * report of `nera check --external`. `validate` and `check` never use the
 * network; this requests every external link once. Rejects when there is no
 * build yet ("run `nera build` first").
 *
 * It requests whatever address a page names, addresses in the local network
 * included. A server that checks sites of others must not call this, but
 * `checkExternalLinks` of @nera-static/validate with a `fetch` that refuses
 * those.
 *
 * @param {{ cwd?: string }} [options] the site's folder (default process.cwd())
 * @returns {Promise<Array<{ file: string, line: number|null,
 *     severity: 'warning', rule: 'link-external', message: string, url: string,
 *     status: 'broken'|'not-confirmed' }>>} the validator's records, never an
 *     error: a foreign server does not decide about the site
 */
export async function checkExternal({ cwd = process.cwd() } = {}) {
    return checkExternalLinks({ cwd })
}

/**
 * The deploy workflow `nera publish` writes into a site as
 * `.github/workflows/deploy.yml`, as text: the very file, generated first
 * line included, so a site whose workflow came from here is left unchanged
 * by a later `nera publish` to the same target.
 *
 * @param {{ target?: string }} [options] `target` is a `nera publish
 *     --target` id: `github-pages` (the default) or `netlify`. Any other id
 *     rejects with a message naming the available ones.
 * @returns {Promise<string>} the workflow file's content
 */
export async function renderDeployWorkflow({ target } = {}) {
    return renderWorkflow(createRegistry().resolve(target))
}
