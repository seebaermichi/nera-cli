import fs from 'node:fs/promises'
import fssync from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { npmErrorLines } from '@nera-static/plugin-utils/process'
import { isPlainObject, isText } from '@nera-static/plugin-utils/values'
import { runNpmAsync, spawnChild } from './npm.js'

// What `--starter` accepts, validated before anything is written because the
// package forms end up on the npm command line:
//   blank                                  → @nera-static/starter-blank
//   @acme/starter-x, nera-starter-x        → verbatim
//   https://github.com/o/r[.git][#ref]     → github:o/r[#ref]
//   github:o/r[#ref]                       → verbatim
//   ./x, ../x, /abs/x                      → read in place
const BARE_STARTER = /^[a-z0-9][a-z0-9._-]*$/
const SCOPED_STARTER = /^@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/
const UNSCOPED_STARTER = /^nera-starter-[a-z0-9][a-z0-9._-]*$/
const GH_OWNER = '[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?'
const GH_REPO = '[A-Za-z0-9._-]+?'
const GH_REF = '[A-Za-z0-9._][A-Za-z0-9._/-]*'
const GITHUB_URL = new RegExp(
    `^https://github\\.com/(${GH_OWNER})/(${GH_REPO})(?:\\.git)?(?:#(${GH_REF}))?$`,
)
const GITHUB_SHORT = new RegExp(
    `^github:(${GH_OWNER})/(${GH_REPO})(?:\\.git)?(?:#(${GH_REF}))?$`,
)
// LOCAL_THEME in scaffold.js, plus absolute paths and `@`: an installed starter
// lies in `node_modules/@nera-static/`. A local path never reaches npm.
const LOCAL_STARTER = /^(?:\.{1,2}(?:\/[A-Za-z0-9._@-]+)*|(?:\/[A-Za-z0-9._@-]+)+)\/?$/

const isLocal = (spec) => LOCAL_STARTER.test(spec)

export function validateStarterSpec(spec) {
    if (
        typeof spec === 'string' &&
        (BARE_STARTER.test(spec) ||
            SCOPED_STARTER.test(spec) ||
            UNSCOPED_STARTER.test(spec) ||
            GITHUB_URL.test(spec) ||
            GITHUB_SHORT.test(spec) ||
            isLocal(spec))
    ) {
        return spec
    }
    throw new Error(
        `Invalid starter "${spec}". Use a starter name (blank), a package ` +
            'name (@scope/starter-x or nera-starter-x), a GitHub URL ' +
            '(https://github.com/owner/repo#ref or github:owner/repo) or a ' +
            'local path (./my-starter).',
    )
}

// Where a (valid) spec comes from: a folder read in place, or a spec for
// `npm pack`.
export function starterSource(spec) {
    validateStarterSpec(spec)
    if (isLocal(spec)) return { kind: 'local', path: spec }
    const gh = spec.match(GITHUB_URL) ?? spec.match(GITHUB_SHORT)
    if (gh) {
        const [, owner, repo, ref] = gh
        return { kind: 'npm', spec: `github:${owner}/${repo}${ref ? `#${ref}` : ''}` }
    }
    if (spec.startsWith('@') || UNSCOPED_STARTER.test(spec)) {
        return { kind: 'npm', spec }
    }
    return { kind: 'npm', spec: `@nera-static/starter-${spec}` }
}

// The advice a failed `npm pack` of a starter ends with.
const STARTER_RETRY =
    'Check the starter name for typos and your network connection, then run `nera new` again.'

// npm's `code E404` and `errno -2` lines, which tell a user nothing.
const NPM_CODE_LINE = /(?:^| )(?:code|errno) /

// A failed `npm pack` with the first line npm says about it in words.
const downloadError = (label, npmSpec, err, retry) => {
    const said = npmErrorLines(err?.stderr).find((line) => !NPM_CODE_LINE.test(line))
    return new Error(
        `Could not download ${label} (npm pack ${npmSpec} failed${said ? `: ${said}` : ''}). ${retry}`,
    )
}

// `exec(cmd, args, options)` as packStarter uses it, async: npm goes through
// src/npm.js (npm.cmd on Windows), everything else straight to spawnChild.
// It may return its stdout or a promise of it; packStarter awaits either.
const defaultExec = (cmd, args, options) =>
    cmd === 'npm' ? runNpmAsync(args, options) : spawnChild(cmd, args, options)

// Remove every symlink below `dir`, following none. A registry may serve a
// tarball that holds some, and reading the README.md or package.json of the
// unpacked package would follow one to any file of this machine.
async function removeSymlinks(dir) {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name)
        if (entry.isSymbolicLink()) await fs.rm(file)
        else if (entry.isDirectory()) await removeSymlinks(file)
    }
}

// Download a package or GitHub starter into a temp folder: `npm pack` (with
// --ignore-scripts, so a git dependency's `prepare` never runs) and `tar`.
// `label` names what is downloaded in the log line and the error (default
// `the starter "<spec>"`), `retry` is the advice the error ends with, and
// `tmpdir` (default os.tmpdir()) the folder the temp folder is made in, so
// pluginFiles can fetch a plugin's tarball the same way.
// npm tarballs unpack to `package/`. tar runs inside the pack folder with
// relative paths only: a Git-for-Windows GNU tar reads the `C:` of an absolute
// Windows path as a remote host. Both children get `env` and `signal`. The
// temp folder is gone on failure, and `cleanup()` removes it after use. An
// abort rejects with `signal.reason`, never a download error. With
// `dropSymlinks` (fetchStarter; pluginFiles refuses links itself) the unpacked
// package holds none. Messages go to `log`; `exec` is injectable for tests.
export async function packStarter(
    npmSpec,
    {
        spec = npmSpec,
        label = `the starter "${spec}"`,
        retry = STARTER_RETRY,
        log = console.log,
        exec = defaultExec,
        env = process.env,
        signal,
        tmpdir = os.tmpdir(),
        dropSymlinks = false,
    } = {},
) {
    signal?.throwIfAborted()
    log(`📦 Downloading ${label}...`)
    const tmp = await fs.mkdtemp(path.join(tmpdir, 'nera-starter-'))
    const cleanup = () => fs.rm(tmp, { recursive: true, force: true })
    try {
        const packDir = path.join(tmp, 'pack')
        const outName = 'out'
        const outDir = path.join(tmp, outName)
        await fs.mkdir(packDir)
        await fs.mkdir(outDir)
        try {
            await exec(
                'npm',
                ['pack', npmSpec, '--ignore-scripts', '--pack-destination', packDir],
                { stdio: 'pipe', env, signal },
            )
        } catch (err) {
            signal?.throwIfAborted()
            throw downloadError(label, npmSpec, err, retry)
        }
        const tarball = (await fs.readdir(packDir)).find((n) => n.endsWith('.tgz'))
        if (!tarball) throw downloadError(label, npmSpec, undefined, retry)
        await exec('tar', ['-xzf', tarball, '-C', `../${outName}`], {
            cwd: packDir,
            stdio: 'pipe',
            env,
            signal,
        })
        if (dropSymlinks) await removeSymlinks(outDir)
        signal?.throwIfAborted()
        return { dir: path.join(outDir, 'package'), cleanup }
    } catch (err) {
        await cleanup()
        signal?.throwIfAborted()
        throw err
    }
}

// The starter as a folder on disk plus a `cleanup()`. A local path is read in
// place (relative to `cwd`) and needs no cleanup. `log` reaches the download
// message; `env` and `signal` reach `npm pack` and `tar` (packStarter).
export async function fetchStarter(
    spec,
    { cwd = process.cwd(), log = console.log, pack = packStarter, env, signal } = {},
) {
    signal?.throwIfAborted()
    const source = starterSource(spec)
    if (source.kind === 'local') {
        const dir = path.resolve(cwd, source.path)
        if (!fssync.existsSync(dir)) {
            throw new Error(
                `Starter folder "${spec}" not found (looked in ${dir}). ` +
                    'Check the path; a local starter is a folder with a package.json.',
            )
        }
        return { dir, cleanup: async () => {} }
    }
    return pack(source.spec, { spec, log, env, signal, dropSymlinks: true })
}

// The starter's package.json. Only a package with a `nera.starter` field is a
// starter; anything else is refused before the site is written. A
// `nera.starter.variants` declaration (shared files at the root, each
// variant's in `variants/<id>/`) is checked here too, and an invalid one is
// refused the same way.
export async function readStarterManifest(dir, spec = dir) {
    let pkg
    try {
        pkg = JSON.parse(await fs.readFile(path.join(dir, 'package.json'), 'utf-8'))
    } catch {
        throw new Error(
            `"${spec}" is not a Nera starter: it has no readable package.json. ` +
                'A starter is a folder whose package.json has a `nera.starter` field.',
        )
    }
    const starter = pkg?.nera?.starter
    if (!isPlainObject(starter)) {
        throw new Error(
            `"${spec}" is not a Nera starter: its package.json has no ` +
                '`nera.starter` field.',
        )
    }
    const problem = variantsProblem(starter, pkg.dependencies)
    if (problem) {
        throw new Error(`"${spec}" is not a valid Nera starter: ${problem}.`)
    }
    return pkg
}

// What `--variant` and `nera.starter.variants[].id` accept.
const VARIANT_ID = /^[a-z0-9][a-z0-9-]*$/

const isVariantId = (id) => typeof id === 'string' && VARIANT_ID.test(id)

export function validateVariantId(id) {
    if (isVariantId(id)) return id
    throw new Error(
        `Invalid variant "${id}". A variant id is lowercase letters, digits ` +
            'and dashes (e.g. werkbank).',
    )
}

// `--variant` as far as it can be checked before the starter is fetched: it
// needs a starter, and its id must be well-formed. Whether the starter
// declares it is known only after the fetch (pickVariant).
export function validateVariantOption(starter, variant) {
    if (variant === undefined) return
    if (starter === undefined) {
        throw new Error('--variant needs --starter: a variant is one look of a starter kit.')
    }
    validateVariantId(variant)
}

// What is wrong with `nera.starter.variants`/`default`, or null. A starter
// without either is fine (it has no variants).
function variantsProblem(starter, dependencies) {
    const { variants } = starter
    if (variants === undefined) {
        return starter.default === undefined
            ? null
            : '`nera.starter.default` names a variant, but there is no `nera.starter.variants`'
    }
    if (!Array.isArray(variants) || variants.length === 0) {
        return '`nera.starter.variants` must be a non-empty list'
    }
    const ids = new Set()
    for (const [i, variant] of variants.entries()) {
        const where = `\`nera.starter.variants[${i}]\``
        if (!isPlainObject(variant)) return `${where} must be a mapping`
        if (!isVariantId(variant.id)) {
            return `${where}.id must be lowercase letters, digits and dashes`
        }
        if (ids.has(variant.id)) return `the variant id "${variant.id}" is declared twice`
        ids.add(variant.id)
        if (!isText(variant.label)) return `the variant "${variant.id}" needs a label`
        if (variant.description !== undefined && typeof variant.description !== 'string') {
            return `the description of the variant "${variant.id}" must be text`
        }
        const names = variant.dependencies ?? []
        if (!Array.isArray(names) || !names.every((name) => typeof name === 'string')) {
            return `the dependencies of the variant "${variant.id}" must be a list of package names`
        }
        const missing = names.find((name) => typeof dependencies?.[name] !== 'string')
        if (missing) {
            return (
                `the variant "${variant.id}" names "${missing}", which is not in ` +
                'the package\'s `dependencies`'
            )
        }
    }
    if (starter.default === undefined) {
        return '`nera.starter.default` must name the variant taken without a choice'
    }
    if (!ids.has(starter.default)) {
        return `\`nera.starter.default\` names "${starter.default}", which is no declared variant`
    }
    return null
}

// The variant `id` of a manifest `readStarterManifest` accepted. Throws for a
// starter without variants and for an id it does not declare.
function findVariant(pkg, id) {
    const { label = pkg.name, variants } = pkg.nera.starter
    if (!variants) throw new Error('This starter has no variants; leave out --variant.')
    const found = variants.find((v) => v.id === id)
    if (found) return found
    throw new Error(
        `The starter "${label}" has no variant "${id}". ` +
            `Choose one of: ${variants.map((v) => v.id).join(', ')}.`,
    )
}

// Which variant of a checked manifest to lay over the shared files: the
// `variant` asked for, else what `chooseVariant({ label, variants, default })`
// returns (interactive callers only), else `default`. null for a starter
// without variants, which never reads `variants/`.
export async function pickVariant(pkg, { variant, chooseVariant } = {}) {
    const starter = pkg.nera.starter
    if (variant !== undefined && variant !== null) {
        return findVariant(pkg, validateVariantId(variant)).id
    }
    if (!starter.variants) return null
    if (!chooseVariant) return starter.default
    const chosen = await chooseVariant({
        label: starter.label ?? pkg.name,
        variants: starter.variants,
        default: starter.default,
    })
    return findVariant(pkg, chosen).id
}

const VARIANTS_DIR = 'variants'

// The folder of a variant, or null when it is missing or reached through a
// symlink (which is never followed, as everywhere in a starter).
const variantDir = (starterDir, variant) => {
    const dir = path.join(starterDir, VARIANTS_DIR, variant)
    for (const p of [path.dirname(dir), dir]) {
        try {
            if (!fssync.lstatSync(p).isDirectory()) return null
        } catch {
            return null
        }
    }
    return dir
}

// Does the starter's config/app.yaml pick a theme? Then the base template's
// own views (nera:scaffold-default) are left out, as with `--theme`. With a
// variant, its own config/app.yaml decides when it has one (it replaces the
// shared one whole), else the root's.
export async function starterSetsTheme(dir, variant = null) {
    const own = variant ? variantDir(dir, variant) : null
    const variantYaml = own ? path.join(own, 'config', 'app.yaml') : null
    const file =
        variantYaml && fssync.existsSync(variantYaml)
            ? variantYaml
            : path.join(dir, 'config', 'app.yaml')
    try {
        const yaml = await fs.readFile(file, 'utf-8')
        return /^theme:[ \t]*[^\s#]/m.test(yaml)
    } catch {
        return false
    }
}

// The only parts of a starter copied into the site. Never its package.json,
// AGENTS.md, CLAUDE.md, .claude/, .agents/, node_modules/ or anything else.
export const STARTER_ENTRIES = ['pages', 'config', 'theme', 'assets', 'plugins', '.neraignore']

// The site's own CLI dependency is never replaced by a starter's.
const OWN_PACKAGE = '@nera-static/nera'

// Copy a folder's STARTER_ENTRIES over the site, file by file (the folder
// wins). Symlinks are not copied.
async function copyEntries(fromDir, targetDir) {
    const notLink = async (src) => !(await fs.lstat(src)).isSymbolicLink()
    for (const entry of STARTER_ENTRIES) {
        const from = path.join(fromDir, entry)
        if (!fssync.existsSync(from) || !(await notLink(from))) continue
        await fs.cp(from, path.join(targetDir, entry), {
            recursive: true,
            force: true,
            filter: notLink,
        })
    }
}

// The starter's dependencies for the site, never `@nera-static/nera`. With a
// variant: the shared ones (named by no variant) plus the chosen variant's,
// all with their top-level ranges, so another variant's theme stays out.
function starterDependencies(pkg, chosen) {
    const elsewhere = new Set(
        chosen
            ? pkg.nera.starter.variants
                .filter((v) => v !== chosen)
                .flatMap((v) => v.dependencies ?? [])
            : [],
    )
    for (const name of chosen?.dependencies ?? []) elsewhere.delete(name)
    return Object.fromEntries(
        Object.entries(pkg.dependencies ?? {}).filter(
            ([name, range]) =>
                name !== OWN_PACKAGE && typeof range === 'string' && !elsewhere.has(name),
        ),
    )
}

async function readFirstSteps(dir) {
    try {
        return firstStepsSection(await fs.readFile(path.join(dir, 'README.md'), 'utf-8'))
    } catch {
        return null
    }
}

// Lay the starter over a scaffolded site, file by file (the starter wins),
// and merge its `dependencies` into the site's package.json. With a `variant`
// (pickVariant; the starter's `default` when it has variants and none is
// given), its `variants/<id>/` entries follow the shared ones and win;
// nothing else under `variants/` is copied. Symlinks are not copied. Returns
// the "First steps" section of the variant's README, else the starter's, or
// null. The one message goes to `log`.
export async function applyStarter(
    targetDir,
    starterDir,
    { log = console.log, variant = null } = {},
) {
    const pkg = await readStarterManifest(starterDir)
    const id = variant ?? pkg.nera.starter.default ?? null
    const chosen = id === null ? null : findVariant(pkg, id)
    const ownDir = chosen ? variantDir(starterDir, chosen.id) : null

    await copyEntries(starterDir, targetDir)
    if (ownDir) await copyEntries(ownDir, targetDir)

    const deps = starterDependencies(pkg, chosen)
    if (Object.keys(deps).length > 0) {
        const pkgPath = path.join(targetDir, 'package.json')
        const site = JSON.parse(await fs.readFile(pkgPath, 'utf-8'))
        site.dependencies = { ...site.dependencies, ...deps }
        await fs.writeFile(pkgPath, `${JSON.stringify(site, null, 4)}\n`)
    }

    const label = pkg.nera.starter.label ?? pkg.name
    const look = chosen ? `, look "${chosen.label}"` : ''
    log(`  ✓ Applied the "${label}" starter${look}${pkg.name ? ` (${pkg.name})` : ''}`)

    return (ownDir ? await readFirstSteps(ownDir) : null) ?? readFirstSteps(starterDir)
}

const FIRST_STEPS = /^## +first steps *#* *$/i
const SECTION_END = /^#{1,2} /
const FENCE = /^ {0,3}(`{3,}|~{3,})/

// The `## First steps` section of a starter README, from its heading to the
// next `#`/`## ` heading or the end, trimmed; null when there is none. Headings
// inside fenced code blocks do not count. Line endings come back as `\n`.
export function firstStepsSection(readme) {
    const lines = readme.replace(/\r\n?/g, '\n').split('\n')
    let fence = null
    let start = -1
    let end = lines.length
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]
        const marker = FENCE.exec(line)?.[1]
        if (fence) {
            // A fence closes on the same character, at least as long, alone on its line.
            const closes = marker && marker[0] === fence[0] && marker.length >= fence.length
            if (closes && line.trim() === marker) fence = null
            continue
        }
        if (marker) {
            fence = marker
            continue
        }
        if (start < 0) {
            if (FIRST_STEPS.test(line)) start = i
        } else if (SECTION_END.test(line)) {
            end = i
            break
        }
    }
    if (start < 0) return null
    return lines.slice(start, end).join('\n').trim()
}

// The starters for `nera new`'s picker, `[{ name, package, description }]`,
// plus `variants: [{ id, label }]` where the catalog has them (official
// starters with bundled variants): the starter catalog (src/catalog.js),
// official ones first. Labels come from the search result's description;
// manifests are not fetched. When the
// registry cannot be reached, the catalog returns the bundled official
// starters. Imported lazily: catalog.js imports this module.
export async function listStarters({ fetch = globalThis.fetch, timeout = 3000 } = {}) {
    const { listCatalog } = await import('./catalog.js')
    const starters = await listCatalog('starters', { fetch, timeout })
    return starters.map(({ name, package: pkg, description, variants }) => ({
        name,
        package: pkg,
        description,
        ...(variants ? { variants } : {}),
    }))
}
