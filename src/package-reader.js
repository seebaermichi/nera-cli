import fs from 'node:fs/promises'
import path from 'node:path'
import { walkFiles } from '@nera-static/plugin-utils/files'
import { isInside } from '@nera-static/plugin-utils/urls'

// What a plugin package holds for a site, read the same way by `nera add`
// (addPlugin, over the installed package) and pluginFiles (over the unpacked
// tarball): its default config, its template bin and the templates that bin
// publishes. Nothing here runs package code.

// The `bin` entry a plugin ships its template publishing under.
const TEMPLATE_SCRIPT = 'publish-template.js'

// The folder of a package whose `.pug` files its template bin publishes
// (plugin-utils' publishAllTemplates, which every bin's file list equals).
const TEMPLATE_FOLDER = 'views'

// The real path of `relative` inside the package `packageDir`, or null when
// it does not exist. `outside` is true when it leads out of the package (a
// `..` or a symbolic link), which a caller must never use.
export async function resolveInPackage(packageDir, relative) {
    let real
    try {
        real = await fs.realpath(path.resolve(packageDir, relative))
    } catch (err) {
        if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null
        throw err
    }
    const outside = !isInside(await fs.realpath(packageDir), real, { self: false })
    return { real, outside }
}

// The real path of the package's default `config/<name>.yaml`, or null when
// it ships none or the file leads out of the package.
export async function defaultConfigSource(packageDir, name) {
    const source = await resolveInPackage(packageDir, path.join('config', `${name}.yaml`))
    return source && !source.outside ? source.real : null
}

// The package's template publishing script, the `bin` entry whose file is
// `publish-template.js`: `{ bin, real, outside }` (`bin` as the manifest
// names it), or null when there is none or its file does not exist. A
// caller refuses one that is `outside`.
export async function templateBin(packageDir) {
    let manifest
    try {
        manifest = JSON.parse(await fs.readFile(path.join(packageDir, 'package.json'), 'utf-8'))
    } catch {
        return null
    }
    const bins = typeof manifest.bin === 'string' ? [manifest.bin] : Object.values(manifest.bin ?? {})
    const bin = bins.find((entry) => typeof entry === 'string' && path.basename(entry) === TEMPLATE_SCRIPT)
    if (!bin) return null
    const script = await resolveInPackage(packageDir, bin)
    return script && { bin, ...script }
}

// Every `.pug` file the template bin publishes, relative to the package's
// `views/` with `/` on every OS, depth first in byte order (walkFiles).
// A `views/` or a file that leads out of the package (a symbolic link) is
// refused before any template is read; `pkg` names the package in that error.
export async function packageTemplates(packageDir, pkg) {
    const views = await resolveInPackage(packageDir, TEMPLATE_FOLDER)
    if (!views) return []
    const outside = views.outside ? [TEMPLATE_FOLDER] : []
    const files = views.outside
        ? []
        : walkFiles(views.real, {
            dotfiles: true,
            ext: '.pug',
            relative: true,
            within: packageDir,
            onSkip: (file) => outside.push(path.relative(views.real, file)),
        })
    if (outside.length > 0) {
        throw new Error(
            `${pkg}'s templates lead out of the package (${outside.join(', ')}); none of them was read.`,
        )
    }
    return files.map((file) => file.split(path.sep).join('/'))
}

// The `views/` file `template` (as packageTemplates lists it) as bytes.
export function readTemplate(packageDir, template) {
    return fs.readFile(path.join(packageDir, TEMPLATE_FOLDER, ...template.split('/')))
}
