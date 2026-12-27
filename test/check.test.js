import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import path from 'node:path'
import fs from 'node:fs/promises'
import os from 'node:os'
import { scaffoldProject } from '../src/scaffold.js'
import { runCheck } from '../src/commands/check.js'
import { linkServer } from './helpers/link-server.js'

// `nera check` delegates to validateOutput from @nera-static/validate. These
// prove the wiring, the "build first" error and the exit-code contract against
// a hand-written public/, without a build or a live process.exit.

// A built page that is clean except for its missing `lang` (a11y-html-lang).
const builtHtml = (htmlAttrs, links = '') =>
    `<!DOCTYPE html>\n<html${htmlAttrs}>\n  <head>\n    <title>T</title>\n  </head>\n  <body>\n` +
    '    <a href="#main">Skip</a><main id="main"><h1>Hi</h1>' + links + '</main>' +
    '<footer><a href="/imprint.html">Imprint</a> <a href="/privacy.html">Privacy</a></footer>\n' +
    '  </body>\n</html>\n'

let workdir, target, log

beforeEach(async () => {
    workdir = await fs.mkdtemp(path.join(os.tmpdir(), 'nera-cli-check-'))
    target = await scaffoldProject('site', { cwd: workdir, install: false })
    log = vi.spyOn(console, 'log').mockImplementation(() => {})
})

afterEach(async () => {
    log.mockRestore()
    await fs.rm(workdir, { recursive: true, force: true })
})

// The same page three times, so the footer's two links lead somewhere.
const writePublic = async (html) => {
    await fs.mkdir(path.join(target, 'public'), { recursive: true })
    for (const page of ['index', 'imprint', 'privacy']) {
        await fs.writeFile(path.join(target, 'public', `${page}.html`), html)
    }
}

const printed = () => log.mock.calls.map((c) => c.join(' ')).join('\n')

describe('nera check', () => {
    it('says to build first when public/ is missing', () => {
        expect(() => runCheck({ cwd: target })).toThrow('run `nera build` first')
    })

    it('returns 0 for a clean output and still ends with the note', async () => {
        await writePublic(builtHtml(' lang="en"'))
        expect(runCheck({ cwd: target })).toBe(0)
        expect(printed()).toContain('No problems found.')
        expect(printed()).toContain('not proof of compliance')
    })

    it('returns 0 when there are warnings only', async () => {
        await writePublic(builtHtml(''))
        expect(runCheck({ cwd: target })).toBe(0)
        expect(printed()).toContain('a11y-html-lang')
        expect(printed()).toContain('0 error(s), 1 warning(s)')
    })

    it('returns 1 when a rule promoted to error fires', async () => {
        await writePublic(builtHtml(''))
        await fs.writeFile(
            path.join(target, 'config', 'validate.yaml'),
            'rules:\n  a11y-html-lang: error\n',
        )
        expect(runCheck({ cwd: target })).toBe(1)
        expect(printed()).toContain('1 error(s), 0 warning(s)')
    })
})

describe('nera check --external', () => {
    let server, error
    const link = (code) => `<a href="${server.base}/${code}">${code}</a>`

    beforeEach(async () => {
        server = await linkServer()
        error = vi.spyOn(console, 'error').mockImplementation(() => {})
    })

    afterEach(async () => {
        vi.restoreAllMocks()
        await server.close()
    })

    it('prints the external report after the normal one and returns 0', async () => {
        await writePublic(builtHtml('', link(404) + link(403) + link(200)))
        expect(await runCheck({ cwd: target, external: true })).toBe(0)
        const [normal, external] = printed().split('\nBroken external links\n')
        expect(normal).toContain('0 error(s), 1 warning(s)')
        expect(normal).not.toContain('link-external')
        expect(external).toContain(`${server.base}/404`)
        expect(external).toContain('External links: 1 broken, 1 not confirmed')
        expect(server.requests.toSorted()).toEqual(['/200', '/403', '/404'])
    })

    it('requests nothing without the flag', async () => {
        await writePublic(builtHtml(' lang="en"', link(404)))
        expect(runCheck({ cwd: target })).toBe(0)
        expect(printed()).not.toContain('xternal links')
        expect(server.requests).toEqual([])
    })

    it('returns 1 for an error of the normal check, though every external link works', async () => {
        await writePublic(builtHtml('', link(200)))
        await fs.writeFile(
            path.join(target, 'config', 'validate.yaml'),
            'rules:\n  a11y-html-lang: error\n',
        )
        expect(await runCheck({ cwd: target, external: true })).toBe(1)
        expect(printed()).toContain('External links: nothing to report.')
    })

    // `fetch` is read when checkExternalLinks is called, so a getter that
    // throws makes the call itself fail.
    it.each([
        ['warning', 0],
        ['error', 1],
    ])('a failed external check is printed and keeps the exit code (%s → %i)', async (level, code) => {
        await writePublic(builtHtml('', link(200)))
        await fs.writeFile(
            path.join(target, 'config', 'validate.yaml'),
            `rules:\n  a11y-html-lang: ${level}\n`,
        )
        vi.spyOn(globalThis, 'fetch', 'get').mockImplementation(() => {
            throw new Error('no fetch')
        })
        expect(await runCheck({ cwd: target, external: true })).toBe(code)
        expect(printed()).toContain('a11y-html-lang')
        expect(error).toHaveBeenCalledWith(
            expect.stringContaining('The external links could not be checked:'),
            'no fetch',
        )
    })

    it('rejects when public/ is missing', async () => {
        await expect(runCheck({ cwd: target, external: true })).rejects.toThrow('run `nera build` first')
    })
})
