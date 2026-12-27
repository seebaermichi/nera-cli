import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import semver from 'semver'
import { resolveSiteModel } from '@nera-static/core'
import { resolveViewsDir } from '@nera-static/plugin-utils'
import { pluginPackage } from '@nera-static/plugin-utils/packages'
import { classifyProject } from './commands/update.js'
import { runNpmAsync } from './npm.js'
import { defaultConfigSource, packageTemplates, readTemplate, templateBin } from './package-reader.js'
import {
    assertLockfileTimeout,
    codedError,
    LOCKFILE_FLAGS,
    packWith,
    runLockfileStep,
    serverNpm,
} from './server-npm.js'

const MANIFEST = 'package.json'
const LOCKFILE = 'package-lock.json'
const APP_CONFIG = 'config/app.yaml'

// How a failed download ends for a library call: there is no command to run.
const RETRY_PLUGIN_FILES = 'Check your network connection, then call pluginFiles again.'

// The one registry the npm step may reach: a site whose dependencies come
// from anywhere else (git, a URL, a folder) is refused before npm runs, so
// npm never fetches with the caller's identity from a host the site names.
const REGISTRY = 'https://registry.npmjs.org/'

// The package.json fields whose values npm resolves into the tree.
const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']

// npm's rule for a package name (validate-npm-package-name, new packages):
// lowercase, optionally scoped, no leading `.` or `_`.
const PACKAGE_NAME = /^(?:@[a-z0-9-*~][a-z0-9-*._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/

// A spec npm reads as a tarball in the site's folder, even without a path:
// `foo.tgz`, `foo.tar.gz`, `foo.tar` (npm-package-arg's file-name rule).
const TARBALL_NAME = /[.](?:tgz|tar\.gz|tar)$/i

// An `overrides` value that points at the root's own spec for a package
// (`"$foo"`), which is checked in its own field.
const OVERRIDE_REFERENCE = /^\$[^\s$]+$/

// What the refusals end with: which sites pluginFiles serves.
const REGISTRY_ONLY =
    `pluginFiles resolves only sites whose packages all come from ${REGISTRY}; ` +
    'give the dependency as a version range or a dist-tag.'

// A spec npm resolves from the registry: a semver range (npm reads ranges
// loosely), a dist-tag, or an `npm:` alias to a registry package with such a
// spec. Everything else (git and GitHub shorthand, URLs, `file:`, `link:`,
// paths, a bare tarball name) is not. A dist-tag is what npm accepts as one: no character
// encodeURIComponent would escape, so no `/` or `:`, and no leading `.`.
export function isRegistrySpec(spec) {
    if (typeof spec !== 'string') return false
    if (spec.startsWith('npm:')) {
        const target = spec.slice('npm:'.length)
        const at = target.indexOf('@', 1)
        const name = at === -1 ? target : target.slice(0, at)
        return PACKAGE_NAME.test(name) && (at === -1 || isRegistrySpec(target.slice(at + 1)))
    }
    if (TARBALL_NAME.test(spec)) return false
    if (semver.validRange(spec, { loose: true }) !== null) return true
    return spec !== '' && !spec.startsWith('.') && encodeURIComponent(spec) === spec
}

// The `field.key` and spec of the first dependency in `manifest` that does
// not come from the registry, or null. `overrides` nests: a value is a spec,
// a `$name` reference, or an object of the same kind (`.` the package itself).
function nonRegistryDependency(manifest) {
    for (const field of DEPENDENCY_FIELDS) {
        for (const [name, spec] of Object.entries(manifest[field] ?? {})) {
            if (!isRegistrySpec(spec)) return { where: `${field}.${name}`, spec }
        }
    }
    const walk = (overrides, where) => {
        if (typeof overrides === 'string') {
            return OVERRIDE_REFERENCE.test(overrides) || isRegistrySpec(overrides)
                ? null
                : { where, spec: overrides }
        }
        if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) {
            return { where, spec: overrides }
        }
        for (const [key, value] of Object.entries(overrides)) {
            const found = walk(value, `${where}.${key}`)
            if (found) return found
        }
        return null
    }
    return manifest.overrides === undefined ? null : walk(manifest.overrides, 'overrides')
}

// A lockfile `version` npm takes from the registry: a semver version, or an
// alias to one (`npm:<name>@<version>`). Version-1 lockfiles write git and
// folder dependencies into `version` instead (`git+ssh://…#<sha>`, `file:…`).
function isRegistryVersion(version) {
    if (typeof version !== 'string') return false
    if (!version.startsWith('npm:')) return semver.valid(version) !== null
    const at = version.lastIndexOf('@')
    return at > 'npm:'.length && semver.valid(version.slice(at + 1)) !== null
}

// The first lockfile entry npm would not take from the registry, as a
// sentence naming it, or null: a `link` (a folder of the site's), a
// `resolved` off REGISTRY, or (version 1) a `version` that is no registry
// version. `packages` is versions 2 and 3, `dependencies` (nested) 1 and 2.
// An entry without `resolved` (the root, a bundled package) is fetched from
// nowhere or from the registry.
function nonRegistryLockEntry(lock) {
    for (const [key, entry] of Object.entries(lock.packages ?? {})) {
        if (entry?.link) return `packages["${key}"] is a link to ${JSON.stringify(entry.resolved)}`
        if (entry?.resolved !== undefined && !String(entry.resolved).startsWith(REGISTRY)) {
            return `packages["${key}"] comes from ${JSON.stringify(entry.resolved)}`
        }
    }
    const walk = (dependencies, where) => {
        for (const [name, entry] of Object.entries(dependencies ?? {})) {
            const at = `${where}["${name}"]`
            if (entry?.resolved !== undefined && !String(entry.resolved).startsWith(REGISTRY)) {
                return `${at} comes from ${JSON.stringify(entry.resolved)}`
            }
            if (!isRegistryVersion(entry?.version)) {
                return `${at} has the version ${JSON.stringify(entry?.version)}`
            }
            const nested = walk(entry.dependencies, `${at}.dependencies`)
            if (nested) return nested
        }
        return null
    }
    return walk(lock.dependencies, 'dependencies')
}

// A site path as GitHub's tree API lists it: relative, `/`-separated, no
// empty, `.` or `..` segment, no backslash or NUL. Anything else could leave
// the folder the site is mirrored into.
function isSitePath(file) {
    return typeof file === 'string'
        && file !== ''
        && !/[\\\0]/.test(file)
        && file.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..')
}

// `read(file)` as bytes, whether it gives a string or a Buffer.
async function readBytes(read, file) {
    const text = await read(file)
    return Buffer.isBuffer(text) ? text : Buffer.from(String(text))
}

// `read(file)` as `{ bytes, value }`, its bytes and their JSON; a parse
// error names the file.
async function readJson(read, file) {
    const bytes = await readBytes(read, file)
    try {
        return { bytes, value: JSON.parse(bytes.toString('utf-8')) }
    } catch (err) {
        throw new Error(`The site's ${file} is not valid JSON: ${err.message}`, { cause: err })
    }
}

// Every check pluginFiles makes before a working folder or npm exists: the
// spec names an official plugin, `paths` and `read` are usable, the site is
// a thin Nera site, and its package.json and lockfile take every package
// from the registry. Returns `{ name, pkg, present, manifest, lock }`:
// `present` the set of `paths`, `manifest` and `lock` the files' bytes
// (`lock` null when the site has no lockfile).
async function checkRequest(spec, { paths, read }) {
    const { name, pkg } = pluginPackage(spec)
    if (!Array.isArray(paths)) {
        throw new TypeError('pluginFiles needs `paths`: every file path of the site, `/`-separated.')
    }
    const bad = paths.find((file) => !isSitePath(file))
    if (bad !== undefined) {
        throw new TypeError(
            `${JSON.stringify(bad)} is no site path: give paths relative to the site's root, ` +
                '`/`-separated, without `.` or `..` segments.',
        )
    }
    if (typeof read !== 'function') {
        throw new TypeError('pluginFiles needs `read(path)`, which returns a file of the site as text.')
    }

    const present = new Set(paths)
    const manifestFile = present.has(MANIFEST) ? await readJson(read, MANIFEST) : null
    const manifest = manifestFile?.value ?? null
    const exists = (file) => present.has(file)
    const kind = manifest ? classifyProject(manifest, undefined, { exists }) : 'unknown'
    if (kind === 'legacy') {
        throw new Error(
            'The site is a legacy Nera site (a clone that vendors the engine). ' +
                'Run `nera update --migrate` in it first, then add the plugin.',
        )
    }
    if (kind !== 'thin') {
        throw new Error(`The site is not a Nera site: no ${MANIFEST} at its root depends on @nera-static/nera.`)
    }

    if (manifest.workspaces !== undefined) {
        throw new Error(
            `The site's ${MANIFEST} has \`workspaces\`, which npm takes from the site's folders. ${REGISTRY_ONLY}`,
        )
    }
    const dependency = nonRegistryDependency(manifest)
    if (dependency) {
        throw new Error(
            `The site's ${MANIFEST} has ${dependency.where}: ${JSON.stringify(dependency.spec)}, ` +
                `which npm would not take from the registry. ${REGISTRY_ONLY}`,
        )
    }

    const lock = present.has(LOCKFILE) ? await readJson(read, LOCKFILE) : null
    const entry = lock && nonRegistryLockEntry(lock.value)
    if (entry) {
        throw new Error(`In the site's ${LOCKFILE}, ${entry}, not ${REGISTRY}. ${REGISTRY_ONLY}`)
    }
    return { name, pkg, present, manifest: manifestFile.bytes, lock: lock?.bytes ?? null }
}

// Write `bytes` to `file` below `dir`, creating its folder.
async function writeInto(dir, file, bytes) {
    const target = path.join(dir, ...file.split('/'))
    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.writeFile(target, bytes)
}

// The site as a skeleton in `dir` (D4): every folder `paths` implies, and of
// the files only package.json, the lockfile and config/app.yaml, which is
// all resolveSiteModel and resolveViewsDir read. So the site's config folder
// and views folder are found by their own rules, not a copy of them.
async function mirrorSkeleton(dir, { present, manifest, lock, appConfig }) {
    for (const file of present) {
        await fs.mkdir(path.join(dir, ...file.split('/').slice(0, -1)), { recursive: true })
    }
    await writeInto(dir, MANIFEST, manifest)
    if (lock) await writeInto(dir, LOCKFILE, lock)
    if (appConfig) await writeInto(dir, APP_CONFIG, appConfig)
}

// `target` (absolute, below the skeleton `dir`) as a site path, or an error
// naming `what` when the site's config sends it out of the site.
function sitePathOf(dir, target, what) {
    const file = path.relative(dir, target).split(path.sep).join('/')
    if (!isSitePath(file)) {
        throw new Error(`The site's ${what} lies outside the site (${APP_CONFIG}); pluginFiles writes nothing there.`)
    }
    return file
}

// `npm install <pkg> --package-lock-only` in a folder that holds only the
// site's package.json and lockfile (D2, D3: no .npmrc, no other file of the
// site). Returns the new `{ manifest, lock, version }`: both files' bytes and
// the version npm resolved. An abort rejects with `signal.reason`. With
// `timeout`, npm gets that many milliseconds, and the error keeps the `code`
// and the `cause` runLockfileStep gives it.
async function resolvePlugin(dir, pkg, { manifest, lock }, { log, signal, timeout, ...npm }) {
    await writeInto(dir, MANIFEST, manifest)
    if (lock) await writeInto(dir, LOCKFILE, lock)
    log(`📦 Resolving ${pkg} for ${MANIFEST} and ${LOCKFILE}...`)
    const args = ['install', pkg, ...LOCKFILE_FLAGS]
    try {
        await runLockfileStep(args, { cwd: dir, signal, timeout, ...npm })
    } catch (err) {
        if (signal?.aborted) throw signal.reason
        const message = `Resolving ${pkg} failed: ${err?.message ?? err}`
        if (timeout === undefined) throw new Error(message, { cause: err })
        throw codedError(err?.code, message, { cause: err?.cause ?? err })
    }
    signal?.throwIfAborted()
    let newLock
    try {
        newLock = await fs.readFile(path.join(dir, LOCKFILE))
    } catch {
        throw new Error(
            `npm wrote no ${LOCKFILE} (\`npm ${args.join(' ')}\`). ` +
                'Check that `package-lock` is not switched off in the npm configuration.',
        )
    }
    const version = JSON.parse(newLock.toString('utf-8')).packages?.[`node_modules/${pkg}`]?.version
    if (!semver.valid(version)) {
        throw new Error(`npm resolved no version of ${pkg} into the site's ${LOCKFILE}.`)
    }
    return { manifest: await fs.readFile(path.join(dir, MANIFEST)), lock: newLock, version }
}

// The package's default config for the site (D1): `{ file, status, content }`,
// `copied` with the package's bytes when the site has no such file, `kept`
// when it has one, `none` when the package ships none. The file lies in the
// site's config folder (resolveSiteModel over the skeleton), as `nera add`'s.
async function configChange(siteDir, packageDir, name, present) {
    const { folders } = resolveSiteModel({ cwd: siteDir })
    const target = path.resolve(siteDir, folders.config, `${name}.yaml`)
    const file = sitePathOf(siteDir, target, 'config folder')
    const source = await defaultConfigSource(packageDir, name)
    if (!source) return { file, status: 'none' }
    if (present.has(file)) return { file, status: 'kept' }
    return { file, status: 'copied', content: await fs.readFile(source) }
}

// The templates the package's `publish-template.js` bin would publish (D5),
// without running it: `{ status, files }`, `none` without such a bin, `kept`
// when the site's `<views>/vendor/plugin-<name>/` exists (the bin skips it),
// else `published` with every `.pug` of the package's `views/` below it.
async function templateChanges(siteDir, packageDir, name, pkg, present) {
    const script = await templateBin(packageDir)
    if (!script) return { status: 'none', files: [] }
    if (script.outside) {
        throw new Error(
            `${pkg}'s template script "${script.bin}" lies outside the package; ` +
                'pluginFiles reads none of its templates.',
        )
    }
    const vendor = sitePathOf(
        siteDir,
        path.join(resolveViewsDir(siteDir), 'vendor', `plugin-${name}`),
        'views folder',
    )
    if ([...present].some((file) => file.startsWith(`${vendor}/`))) return { status: 'kept', files: [] }
    const files = []
    for (const template of await packageTemplates(packageDir, pkg)) {
        files.push({ path: `${vendor}/${template}`, content: await readTemplate(packageDir, template) })
    }
    return { status: 'published', files }
}

// The file changes `nera add <spec>` would make to a site, for a caller that
// has no site folder: the site is given as `paths` (every file path, `/`-
// separated, as GitHub's tree API lists them) and `read(path)` (a file's
// text, sync or async; asked only for package.json, package-lock.json and
// config/app.yaml).
//
// Every refusal comes before a working folder or npm exists: a spec that is
// no official plugin, a site that is not thin, and a site whose package.json
// or lockfile takes a package from anywhere but the npm registry (git, URLs,
// `file:`, `link:`, workspaces).
//
// Then, in a working folder under `tmpdir` that is removed on every way out
// (result, error, abort): `npm install <pkg> --package-lock-only
// --ignore-scripts` next to a copy of the site's package.json and lockfile
// (D2, D3), `npm pack --ignore-scripts` of the resolved version and `tar`
// (packStarter), and the package's default config and templates read the way
// `nera add` reads them (package-reader.js), into a skeleton of the site
// (D4). No package code runs. Progress lines go to `log` (default
// console.log), npm's and tar's output nowhere; `env` reaches every child,
// `signal` kills the running one and rejects with `signal.reason`.
//
// Returns `{ plugin, version, config: { file, status }, templates, files }`:
// the package and the version npm resolved, the site's config file with
// `copied | kept | none`, `published | kept | none`, and the files that are
// new or change as `{ path, content }` (`content` a Buffer): package.json and
// package-lock.json when npm changed them, the config when copied, then the
// templates in walkFiles' order.
//
// Two options for a server, both off by default and the same as siteFiles':
// - `lockfileTimeout`: how many milliseconds the `npm install` step may take.
//   Past it npm is killed and the promise rejects with `code:
//   'registry_timeout'`; npm failing there rejects with `code:
//   'registry_failed'`. With it, every child runs in a process group of its
//   own. The download has no timeout; `signal` bounds it.
// - `isolateNpm`: both npm calls get only `PATH` and the registry of `env`,
//   read no npmrc of the caller, and run and cache inside the working folder.
//   Whatever else a caller put into `env` to hold npm back (a proxy, git
//   settings) is gone too.
//
// `execNpm(args, options)` and `tmpdir` (default os.tmpdir()) are for tests.
export async function pluginFiles(spec, options = {}) {
    const {
        log = console.log,
        env = process.env,
        signal,
        lockfileTimeout,
        isolateNpm = false,
        execNpm = runNpmAsync,
        tmpdir = os.tmpdir(),
    } = options
    assertLockfileTimeout(lockfileTimeout)
    const request = await checkRequest(spec, options)
    const { name, pkg, present } = request
    const appConfig = present.has(APP_CONFIG) ? await readBytes(options.read, APP_CONFIG) : null
    signal?.throwIfAborted()

    const workDir = await fs.mkdtemp(path.join(tmpdir, 'nera-plugin-files-'))
    try {
        const siteDir = path.join(workDir, 'site')
        await mirrorSkeleton(siteDir, { ...request, appConfig })
        const npm = await serverNpm(workDir, {
            env,
            execNpm,
            group: lockfileTimeout !== undefined,
            isolate: isolateNpm,
        })
        const resolved = await resolvePlugin(path.join(workDir, 'npm'), pkg, request, {
            log,
            signal,
            timeout: lockfileTimeout,
            env: npm.env,
            execNpm: npm.execNpm,
        })

        const pack = npm.pack ?? packWith(npm)
        const { dir: packageDir } = await pack(`${pkg}@${resolved.version}`, {
            label: `${pkg}@${resolved.version}`,
            retry: RETRY_PLUGIN_FILES,
            log,
            env: npm.env,
            signal,
            tmpdir: workDir,
        })

        const config = await configChange(siteDir, packageDir, name, present)
        const templates = await templateChanges(siteDir, packageDir, name, pkg, present)
        signal?.throwIfAborted()

        const files = []
        if (!resolved.manifest.equals(request.manifest)) files.push({ path: MANIFEST, content: resolved.manifest })
        if (!request.lock || !resolved.lock.equals(request.lock)) {
            files.push({ path: LOCKFILE, content: resolved.lock })
        }
        if (config.status === 'copied') files.push({ path: config.file, content: config.content })
        files.push(...templates.files)

        return {
            plugin: pkg,
            version: resolved.version,
            config: { file: config.file, status: config.status },
            templates: templates.status,
            files,
        }
    } finally {
        await fs.rm(workDir, { recursive: true, force: true })
    }
}
