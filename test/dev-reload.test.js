import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { startServer } from '../src/commands/serve.js'
import {
    createRebuilder,
    reloadBrowser,
    startDevServer,
} from '../src/commands/dev.js'

// The real wire of the browser reload: Vite 8 serving `public/`, a browser-like
// HMR client connected to it, and the server, reload and rebuild loop `runDev`
// uses. The build deletes and recreates `public/`, as core's run() does.
// Vite ≥ 6 accepts a socket only with the `vite-hmr` subprotocol and, when an
// Origin is sent, the server's token.

// Many times the 100 ms at which Vite's file watcher polls: enough for it to
// have seen the folder before a build, to report a half-written `public/`, and
// for a late reload to arrive. The `nera serve` test below is the proof: it
// gets the watcher's reload after the same wait.
const SETTLE = 1000

// Above the settling times plus the 5 s of `waitForMessage`, so that its
// message, not vitest's timeout, names a failure.
const TIMEOUT = 15_000

const PAGE = 'index.html'
const STYLE = 'css/main.css'
const SCRIPT = 'js/main.js'

describe('browser reload over the real Vite server', () => {
    let site, server, socket, messages

    const writePublic = async (file, content) => {
        const target = path.join(site, 'public', file)
        await fs.mkdir(path.dirname(target), { recursive: true })
        await fs.writeFile(target, content)
    }
    const writePage = (body) =>
        writePublic(PAGE, `<!doctype html><title>t</title><p>${body}</p>`)
    const writeStyle = (name) => writePublic(STYLE, `.${name} { color: red }`)
    const writeScript = (name) =>
        writePublic(SCRIPT, `console.log('${name}')`)

    const deletePublic = () =>
        fs.rm(path.join(site, 'public'), { recursive: true })

    const start = async (startFn) => {
        // Port 0: the OS picks a free port, never the 3000 a real `nera dev` may hold.
        server = await startFn(0, false, { root: path.join(site, 'public') })
        const { port } = server.httpServer.address()

        messages = []
        socket = new WebSocket(
            `ws://localhost:${port}/?token=${server.config.webSocketToken}`,
            'vite-hmr',
        )
        socket.addEventListener('message', (event) =>
            messages.push(JSON.parse(event.data)),
        )
        await waitForMessage('connected')
        await sleep(SETTLE)
    }

    const received = (type) => messages.filter((m) => m.type === type)

    const waitForMessage = (type) =>
        vi.waitFor(
            () => expect(received(type), `"${type}" messages`).not.toEqual([]),
            { timeout: 5000 },
        )

    // What a browser gets for `file`, linked from a page.
    const get = async (file, accept = '*/*') => {
        const { port } = server.httpServer.address()
        const response = await fetch(`http://localhost:${port}/${file}`, {
            headers: { accept },
        })
        return response.text()
    }
    const getStyle = () => get(STYLE, 'text/css,*/*;q=0.1')

    beforeEach(async () => {
        site = await fs.realpath(
            await fs.mkdtemp(path.join(os.tmpdir(), 'nera-dev-reload-')),
        )
        // A real site has a package.json; without one Vite puts its cache
        // (`.vite/deps_temp_*`) inside its root, public/, and the rebuild's
        // delete races it (ENOTEMPTY).
        await fs.writeFile(path.join(site, 'package.json'), '{}')
        await writePage('before')
        await writeStyle('before')
        await writeScript('before')
    })

    afterEach(async () => {
        vi.restoreAllMocks()
        socket?.close()
        await server?.close()
        socket = undefined
        server = undefined
        await fs.rm(site, { recursive: true, force: true })
    })

    it('nera dev: no reload while public/ is rewritten, exactly one after the build', async () => {
        await start(startDevServer)

        let duringBuild
        const rebuild = createRebuilder({
            build: async () => {
                await deletePublic()
                await sleep(SETTLE)
                await writePage('after')
                await sleep(SETTLE)
                await writeStyle('after')
                duringBuild = received('full-reload')
            },
            onBuilt: () => reloadBrowser(server),
        })
        await rebuild()
        await waitForMessage('full-reload')
        await sleep(SETTLE)

        expect(duringBuild).toEqual([])
        expect(received('full-reload')).toEqual([
            { type: 'full-reload', path: '*' },
        ])
        expect(await get('')).toContain('<p>after</p>')
    }, TIMEOUT)

    it('nera dev: linked CSS and JS are new once the reload arrives', async () => {
        await start(startDevServer)
        expect(await getStyle()).toContain('.before')
        expect(await get(SCRIPT)).toContain('before')

        const rebuild = createRebuilder({
            build: async () => {
                await deletePublic()
                await writePage('after')
                await writeStyle('after')
                await writeScript('after')
            },
            onBuilt: () => reloadBrowser(server),
        })
        await rebuild()
        await waitForMessage('full-reload')

        expect(await getStyle()).toContain('.after')
        expect(await get(SCRIPT)).toContain('after')
    }, TIMEOUT)

    it('nera dev: no reload after a build that fails half-way', async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {})
        await start(startDevServer)

        const rebuild = createRebuilder({
            build: async () => {
                await deletePublic()
                await writePage('after')
                throw new Error('bad frontmatter')
            },
            onBuilt: () => reloadBrowser(server),
        })
        await rebuild()
        await sleep(SETTLE)

        expect(error).toHaveBeenCalledWith('❌ Build error:', 'bad frontmatter')
        expect(received('full-reload')).toEqual([])
    }, TIMEOUT)

    // `nera serve` has no rebuild loop: Vite's own watcher is what notices a
    // separate `nera build`.
    it('nera serve: still reloads when a served page changes', async () => {
        await start(startServer)

        await writePage('after')

        await waitForMessage('full-reload')
    }, TIMEOUT)
})
