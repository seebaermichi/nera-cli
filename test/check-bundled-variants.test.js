import { describe, it, expect, vi } from 'vitest'
import { checkBundledVariants, compareVariants } from '../scripts/check-bundled-variants.js'

const PKG = '@nera-static/starter-business'
const LOOKS = [
    { id: 'plain', label: 'Plain' },
    { id: 'werkbank', label: 'Werkbank' },
    { id: 'tresen', label: 'Tresen' },
]

// A registry `/<pkg>/latest` answer; `variants` as `nera.starter.variants`
// publishes them, with the fields the bundled list leaves out.
const manifest = (variants) => ({
    name: PKG,
    nera: {
        starter: {
            label: 'Business',
            default: variants?.[0]?.id,
            variants: variants?.map((variant) => ({
                ...variant,
                description: `${variant.label} description`,
                dependencies: [`@nera-static/theme-${variant.id}`],
            })),
        },
    },
})

const fakeFetch = (answers) =>
    vi.fn(async (url) => {
        const answer = answers[decodeURIComponent(url)]
        return answer === undefined
            ? { ok: false, status: 404 }
            : { ok: true, status: 200, json: async () => answer }
    })

describe('compareVariants', () => {
    it('passes equal lists and two empty ones', () => {
        expect(compareVariants(PKG, LOOKS, LOOKS)).toEqual([])
        expect(compareVariants(PKG, undefined, undefined)).toEqual([])
    })

    it.each([
        ['a missing variant', LOOKS.slice(0, 2)],
        ['a renamed id', [LOOKS[0], { id: 'werk', label: 'Werkbank' }, LOOKS[2]]],
        ['a renamed label', [LOOKS[0], { id: 'werkbank', label: 'Workshop' }, LOOKS[2]]],
        ['a reordered list', [LOOKS[1], LOOKS[0], LOOKS[2]]],
        ['an extra variant', [...LOOKS, { id: 'sprechzeit', label: 'Sprechzeit' }]],
    ])('fails %s, naming the package', (_, bundled) => {
        const problems = compareVariants(PKG, bundled, LOOKS)
        expect(problems).toHaveLength(1)
        expect(problems[0]).toContain(PKG)
    })

    it('fails published variants the bundled entry lacks', () => {
        expect(compareVariants(PKG, undefined, LOOKS)).toEqual([
            `${PKG}: bundled variants none differ from the published ` +
                'plain (Plain), werkbank (Werkbank), tresen (Tresen)',
        ])
    })
})

describe('checkBundledVariants', () => {
    const blank = { name: 'blank', package: '@nera-static/starter-blank' }
    const business = { name: 'business', package: PKG, variants: LOOKS }
    const url = (pkg) => `https://registry.npmjs.org/${pkg}/latest`

    it('reads each starter\'s latest manifest and passes when all agree', async () => {
        const fetch = fakeFetch({
            [url(blank.package)]: { name: blank.package, nera: { starter: { label: 'Blank' } } },
            [url(PKG)]: manifest(LOOKS),
        })
        expect(await checkBundledVariants({ fetch, starters: [blank, business] })).toEqual([])
        expect(fetch).toHaveBeenCalledTimes(2)
    })

    it('fails a starter whose published variants differ', async () => {
        const fetch = fakeFetch({
            [url(blank.package)]: manifest(LOOKS),
            [url(PKG)]: manifest(LOOKS.slice(1)),
        })
        const problems = await checkBundledVariants({ fetch, starters: [blank, business] })
        expect(problems).toHaveLength(2)
        expect(problems[0]).toContain(blank.package)
        expect(problems[1]).toContain(PKG)
    })

    it('fails a starter the registry does not serve', async () => {
        const fetch = fakeFetch({})
        expect(await checkBundledVariants({ fetch, starters: [business] })).toEqual([
            `${PKG}: the registry answered 404`,
        ])
    })
})
