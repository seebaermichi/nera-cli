// Compares the variants `BUNDLED_STARTERS` (src/starters.js) keeps by hand
// with the `nera.starter.variants` of each starter's latest published
// manifest: ids and labels, in order, in both directions. A starter published
// with variants the bundled entry lacks fails as much as a bundled variant
// that is missing, renamed or moved. Network only here: it runs as its own
// job in .github/workflows/smoke.yml; the unit test stubs `fetch`.
//
// Usage: node scripts/check-bundled-variants.js
import { pathToFileURL } from 'node:url'
import { BUNDLED_STARTERS } from '../src/starters.js'

const REGISTRY = 'https://registry.npmjs.org'
const TIMEOUT_MS = 10_000

const describeVariants = (variants) =>
    variants.length === 0
        ? 'none'
        : variants.map(({ id, label }) => `${id} (${label})`).join(', ')

/**
 * The differences between one starter's bundled and published variants.
 *
 * @param {string} pkg the starter's package name, named in every message
 * @param {{ id: string, label: string }[]} [bundled]
 * @param {{ id: string, label: string }[]} [published]
 * @returns {string[]} one message per difference; empty when they agree
 */
export function compareVariants(pkg, bundled = [], published = []) {
    const length = Math.max(bundled.length, published.length)
    for (let index = 0; index < length; index++) {
        const ours = bundled[index]
        const theirs = published[index]
        if (ours?.id !== theirs?.id || ours?.label !== theirs?.label) {
            return [
                `${pkg}: bundled variants ${describeVariants(bundled)} ` +
                    `differ from the published ${describeVariants(published)}`,
            ]
        }
    }
    return []
}

/**
 * Checks every bundled starter against its latest published manifest.
 *
 * @param {{ fetch?: typeof fetch, starters?: typeof BUNDLED_STARTERS }} [options]
 * @returns {Promise<string[]>} one message per starter that differs or
 *   could not be read; empty when all agree
 */
export async function checkBundledVariants({
    fetch = globalThis.fetch,
    starters = BUNDLED_STARTERS,
} = {}) {
    const problems = []
    for (const starter of starters) {
        const url = `${REGISTRY}/${starter.package.replace('/', '%2F')}/latest`
        const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) })
        if (!response.ok) {
            problems.push(`${starter.package}: the registry answered ${response.status}`)
            continue
        }
        const manifest = await response.json()
        const published = (manifest.nera?.starter?.variants ?? [])
            .map(({ id, label }) => ({ id, label }))
        problems.push(...compareVariants(starter.package, starter.variants, published))
    }
    return problems
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
    const problems = await checkBundledVariants()
    for (const problem of problems) {
        console.error(`✖ ${problem}`)
    }
    if (problems.length > 0) {
        process.exitCode = 1
    } else {
        console.log(`✔ the variants of ${BUNDLED_STARTERS.length} bundled starters match npm`)
    }
}
