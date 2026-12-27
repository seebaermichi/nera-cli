import fssync from 'node:fs'
import path from 'node:path'
import run, { resolveSiteModel } from '@nera-static/core'
import { isInside } from '@nera-static/plugin-utils/urls'
import { textOr } from '@nera-static/plugin-utils/values'
import { parsePort, startServer } from './serve.js'

// Build once, serve `public/`, then rebuild on any change to the site's
// sources. `run()` already copies assets as part of a build, so a single
// watcher over pages/, config/ and the presentation folder covers everything —
// no separate asset-copy watcher (this replaces the old `concurrently` script
// that chained render + vite + watch-assets + nodemon).
//
// This is the code form of the previous npm-script orchestration. chokidar is
// imported lazily so loading this module does not require it to be installed.
export async function runDev(args = []) {
    const port = parsePort(args)

    await run()
    const server = await startDevServer(port)
    server.printUrls()

    const { default: chokidar } = await import('chokidar')

    const watched = new Set(watchTargets())
    const watcher = chokidar.watch([...watched], { ignoreInitial: true })

    const rebuild = createRebuilder({
        build: run,
        // config/app.yaml may now name a different local theme — start
        // watching it too. A dropped one stays watched; that only costs an
        // extra rebuild if it is edited.
        afterBuild: () => {
            for (const dir of watchTargets()) {
                if (!watched.has(dir)) {
                    watched.add(dir)
                    watcher.add(dir)
                }
            }
        },
        // The only reload the browser gets: Vite's own watcher is off.
        onBuilt: () => reloadBrowser(server),
    })

    watcher.on('all', async (event, filePath) => {
        console.log(
            `↻ ${event} ${path.relative(process.cwd(), filePath)} — rebuilding`,
        )
        await rebuild()
    })

    return server
}

// The server of `nera dev`: `startServer` without Vite's file watcher. run()
// changes public/, Vite's root, file by file, and the watcher sends a reload
// for the first ones already. A tab that follows it can load a page from before
// the build with a stylesheet from after it, and is reloaded again and again.
export const startDevServer = (port, open, options) =>
    startServer(port, open, { ...options, watch: false })

// Reload every open tab, with the new files: Vite keeps each CSS and JS file it
// has served in its module graph, and without its watcher nothing else clears
// that, so the reloaded page would get the old ones.
export function reloadBrowser(server) {
    for (const { moduleGraph } of Object.values(server.environments)) {
        moduleGraph.invalidateAll()
    }
    server.ws.send({ type: 'full-reload', path: '*' })
}

// The rebuild loop of `nera dev`. Rebuilds are serialised: changes that land
// mid-build coalesce into one re-run. `afterBuild` runs after every build,
// failed ones included; `onBuilt` (the browser reload) only after a build
// that resolved, never before or in parallel with it, and not when a re-run
// follows at once: that one changes public/ while the tab is loading, and
// reloads when it is done. A failed build leaves the browser alone — the
// terminal shows the error, the next good build reloads.
export function createRebuilder({
    build,
    afterBuild = () => {},
    onBuilt = () => {},
}) {
    let building = false
    let queued = false
    const rebuild = async () => {
        if (building) {
            queued = true
            return
        }
        building = true
        let built = false
        try {
            await build()
            built = true
        } catch (err) {
            console.error('❌ Build error:', err.message)
        }
        building = false
        afterBuild()
        if (built && !queued) onBuilt()
        if (queued) {
            queued = false
            await rebuild()
        }
    }
    return rebuild
}

// What a rebuild depends on: pages/, config/, the site's presentation folder
// — theme/ in the current layout, or the deprecated root views/ on an
// unmigrated site — and a LOCAL theme (`theme: ./themes/classic`, or the same
// via NERA_THEME), which lives outside all of those. The theme is resolved
// through core, so the watcher follows exactly the spec the build uses. Only
// the theme's payload folders are watched, never its root: `theme: .` makes
// the root the site itself, and watching public/ would rebuild forever. An
// installed theme package under node_modules is left alone: it changes only on
// npm install, and watching node_modules is expensive.
//
// Also the site's data folder, which @nera-static/plugin-page-data reads:
// `folders.data` from app.yaml, else `data` (see dataFolder below).
export function watchTargets(cwd = process.cwd()) {
    const dirs = [
        'pages',
        'config',
        fssync.existsSync(path.join(cwd, 'theme')) ? 'theme' : 'views',
    ].map((d) => path.join(cwd, d))

    const { theme, folders } = resolveSiteModel({ cwd })
    if (theme && !theme.root.split(path.sep).includes('node_modules')) {
        dirs.push(
            theme.viewsRoot,
            theme.assetsRoot,
            path.join(theme.root, 'config'),
        )
    }

    const data = dataFolder(cwd, folders)
    if (data) dirs.push(data)

    return [...new Set(dirs)].filter((d) => fssync.existsSync(d))
}

// The folder plugin-page-data reads, with the plugin's own fallback: a
// missing, empty or non-string `folders.data` means `data`
// (resolveDataFolder in nera-plugin-page-data/src/config.js). null when it
// overlaps the build output in either direction — `.` or `..` contain
// public/, `public/x` lies inside it — since every build rewrites public/
// and watching it would rebuild forever.
const dataFolder = (cwd, folders) => {
    const dir = path.resolve(cwd, textOr(folders.data, 'data'))
    const dist = path.resolve(cwd, folders.dist)
    return isInside(dist, dir) || isInside(dir, dist) ? null : dir
}
