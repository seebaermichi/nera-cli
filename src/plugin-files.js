import semver from 'semver'
import { pluginPackage } from '@nera-static/plugin-utils/packages'
import { classifyProject } from './commands/update.js'

const MANIFEST = 'package.json'
const LOCKFILE = 'package-lock.json'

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

// `read(file)` parsed as JSON; a parse error names the file.
async function readJson(read, file) {
    const text = await read(file)
    try {
        return JSON.parse(String(text))
    } catch (err) {
        throw new Error(`The site's ${file} is not valid JSON: ${err.message}`, { cause: err })
    }
}

// Every check pluginFiles makes before a working folder or npm exists: the
// spec names an official plugin, `paths` and `read` are usable, the site is
// a thin Nera site, and its package.json and lockfile take every package
// from the registry. Returns `{ name, pkg, manifest, lock }` (`lock` null
// when the site has no lockfile).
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
    const manifest = present.has(MANIFEST) ? await readJson(read, MANIFEST) : null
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
    const entry = lock && nonRegistryLockEntry(lock)
    if (entry) {
        throw new Error(`In the site's ${LOCKFILE}, ${entry}, not ${REGISTRY}. ${REGISTRY_ONLY}`)
    }
    return { name, pkg, manifest, lock }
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
export async function pluginFiles(spec, options = {}) {
    const { pkg } = await checkRequest(spec, options)
    return { plugin: pkg }
}
