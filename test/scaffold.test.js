import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import path from 'node:path'
import fs from 'node:fs/promises'
import fssync from 'node:fs'
import os from 'node:os'
import YAML from 'yaml'
import { listFiles } from '@nera-static/test-utils'
import {
    createSite,
    scaffoldProject,
    setAppValue,
    addLangTranslations,
    validateSiteName,
    validateLang,
    validateProjectName,
    validateThemeSpec,
    projectNameFromDir,
    templateDir,
    probeNpmVersion,
    assertNpmCanInstall,
} from '../src/scaffold.js'
import { skillSourceDir } from '../src/skill.js'
import { fetchStarter, packStarter } from '../src/starter.js'
import { parseNewArgs } from '../src/commands/new.js'

// The range a new or migrated site gets for this CLI: its own version.
const OWN_RANGE = `^${JSON.parse(fssync.readFileSync(path.resolve(import.meta.dirname, '../package.json'), 'utf-8')).version}`

// The scoped override from @nera-static/core's README that keeps `npm audit`
// clean until core requires a js-beautify with a fixed glob/minimatch. Scoped
// under js-beautify only: it must never replace the site's other copies.
const JS_BEAUTIFY_OVERRIDES = {
    'js-beautify': {
        glob: '^15.0.14',
        editorconfig: { minimatch: '^11.0.1' },
    },
}

let workdir

beforeEach(async () => {
    workdir = await fs.mkdtemp(path.join(os.tmpdir(), 'nera-scaffold-'))
})

afterEach(async () => {
    await fs.rm(workdir, { recursive: true, force: true })
})

describe('validateProjectName', () => {
    it('accepts a normal name', () => {
        expect(validateProjectName('my-site')).toBe('my-site')
    })

    it('rejects empty, traversal and shell-unsafe names', () => {
        expect(() => validateProjectName('')).toThrow()
        expect(() => validateProjectName('../evil')).toThrow()
        expect(() => validateProjectName('.hidden')).toThrow()
        expect(() => validateProjectName('a b')).toThrow()
    })
})

describe('scaffoldProject', () => {
    it('creates a thin site from the template without installing', async () => {
        const target = await scaffoldProject('my-site', {
            cwd: workdir,
            install: false,
        })

        expect(target).toBe(path.join(workdir, 'my-site'))
        // Core structure copied.
        for (const rel of [
            'package.json',
            'config/app.yaml',
            'pages/index.md',
            'pages/imprint.md',
            'pages/privacy.md',
            'theme/views/layouts/layout.pug',
            'theme/views/pages/default.pug',
        ]) {
            expect(fssync.existsSync(path.join(target, rel))).toBe(true)
        }
    })

    it('renames _gitignore to .gitignore and never ships _gitignore', async () => {
        const target = await scaffoldProject('g', { cwd: workdir, install: false })
        expect(fssync.existsSync(path.join(target, '.gitignore'))).toBe(true)
        expect(fssync.existsSync(path.join(target, '_gitignore'))).toBe(false)
    })

    it('personalizes package.json: one dependency, named after the project', async () => {
        const target = await scaffoldProject('acme', { cwd: workdir, install: false })
        const pkg = JSON.parse(
            await fs.readFile(path.join(target, 'package.json'), 'utf-8'),
        )
        expect(pkg.name).toBe('acme')
        expect(pkg.dependencies).toEqual({ '@nera-static/nera': OWN_RANGE })
        expect(OWN_RANGE).not.toBe('^1.0.0')
        expect(pkg.scripts).toMatchObject({
            dev: 'nera dev',
            build: 'nera build',
            serve: 'nera serve',
            validate: 'nera validate',
            check: 'nera build --check',
        })
    })

    it('ships the scoped js-beautify overrides, and no other override', async () => {
        const target = await scaffoldProject('acme', { cwd: workdir, install: false })
        const pkg = JSON.parse(
            await fs.readFile(path.join(target, 'package.json'), 'utf-8'),
        )
        expect(pkg.overrides).toEqual(JS_BEAUTIFY_OVERRIDES)
        expect(Object.keys(pkg.overrides)).toEqual(['js-beautify'])
    })

    it('refuses to overwrite an existing directory', async () => {
        await scaffoldProject('dup', { cwd: workdir, install: false })
        await expect(
            scaffoldProject('dup', { cwd: workdir, install: false }),
        ).rejects.toThrow(/already exists/)
    })

    it('ships a _gitignore (not .gitignore) in the template so npm keeps it', () => {
        // npm strips a literal .gitignore from tarballs; the template must carry
        // the underscore form for scaffolding to reproduce it.
        expect(fssync.existsSync(path.join(templateDir(), '_gitignore'))).toBe(true)
        expect(fssync.existsSync(path.join(templateDir(), '.gitignore'))).toBe(false)
    })
})

describe('scaffoldProject in the current folder (`nera new .`)', () => {
    const inPlace = (dir, name = '.') =>
        scaffoldProject(name, { cwd: dir, install: false })

    it('scaffolds into an empty folder, named after it', async () => {
        const dir = path.join(workdir, 'bakery')
        await fs.mkdir(dir)
        expect(await inPlace(dir)).toBe(dir)
        const pkg = JSON.parse(await read(dir, 'package.json'))
        expect(pkg.name).toBe('bakery')
        for (const rel of ['config/app.yaml', 'pages/index.md', '.gitignore']) {
            expect(fssync.existsSync(path.join(dir, rel))).toBe(true)
        }
    })

    it('accepts ./ as well', async () => {
        const dir = path.join(workdir, 'site')
        await fs.mkdir(dir)
        await inPlace(dir, './')
        expect(fssync.existsSync(path.join(dir, 'package.json'))).toBe(true)
    })

    it('ignores dotfiles such as .git', async () => {
        const dir = path.join(workdir, 'repo')
        await fs.mkdir(path.join(dir, '.git'), { recursive: true })
        await inPlace(dir)
        expect(fssync.existsSync(path.join(dir, 'pages/index.md'))).toBe(true)
        expect(fssync.existsSync(path.join(dir, '.git'))).toBe(true)
    })

    it('keeps an existing .gitignore and says so', async () => {
        const dir = path.join(workdir, 'repo')
        await fs.mkdir(dir)
        await fs.writeFile(path.join(dir, '.gitignore'), 'mine\n')
        const logs = []
        const spy = vi.spyOn(console, 'log').mockImplementation((m) => logs.push(m))
        try {
            await inPlace(dir)
        } finally {
            spy.mockRestore()
        }
        expect(await read(dir, '.gitignore')).toBe('mine\n')
        expect(logs.filter((m) => /Kept your existing \.gitignore/.test(m)))
            .toHaveLength(1)
    })

    it('accepts a folder holding only AGENTS.md and CLAUDE.md and keeps both', async () => {
        const dir = path.join(workdir, 'agent')
        await fs.mkdir(dir)
        await fs.writeFile(path.join(dir, 'AGENTS.md'), 'my agents\n')
        await fs.writeFile(path.join(dir, 'CLAUDE.md'), 'my claude\n')
        const logs = []
        const spy = vi.spyOn(console, 'log').mockImplementation((m) => logs.push(m))
        try {
            await inPlace(dir)
        } finally {
            spy.mockRestore()
        }
        expect(await read(dir, 'AGENTS.md')).toBe('my agents\n')
        expect(await read(dir, 'CLAUDE.md')).toBe('my claude\n')
        for (const rel of ['package.json', 'config/app.yaml', 'pages/index.md']) {
            expect(fssync.existsSync(path.join(dir, rel))).toBe(true)
        }
        for (const name of ['AGENTS.md', 'CLAUDE.md']) {
            expect(logs.filter((m) => m === `  • Kept your existing ${name}`))
                .toHaveLength(1)
        }
    })

    it('still refuses AGENTS.md next to another file, or in another case', async () => {
        for (const files of [['AGENTS.md', 'notes.txt'], ['agents.md']]) {
            const dir = await fs.mkdtemp(path.join(workdir, 'busy-'))
            for (const f of files) await fs.writeFile(path.join(dir, f), 'x')
            await expect(inPlace(dir)).rejects.toThrow(/not empty/)
            expect((await fs.readdir(dir)).sort()).toEqual([...files].sort())
        }
    })

    it('refuses a non-empty folder and writes nothing', async () => {
        const dir = path.join(workdir, 'busy')
        await fs.mkdir(dir)
        await fs.writeFile(path.join(dir, 'notes.txt'), 'x')
        await expect(inPlace(dir)).rejects.toThrow(/not empty \(notes\.txt\)/)
        expect(await fs.readdir(dir)).toEqual(['notes.txt'])
    })

    it('rejects an invalid theme before writing anything', async () => {
        const dir = path.join(workdir, 'empty')
        await fs.mkdir(dir)
        await expect(
            scaffoldProject('.', { cwd: dir, install: false, theme: 'a b' }),
        ).rejects.toThrow(/Invalid theme/)
        expect(await fs.readdir(dir)).toEqual([])
    })

    it('normalises the folder name into a valid package name', async () => {
        const dir = path.join(workdir, 'My Site')
        await fs.mkdir(dir)
        await inPlace(dir)
        expect(JSON.parse(await read(dir, 'package.json')).name).toBe('my-site')
    })

    it('still rejects .., absolute paths and other dot spellings', async () => {
        for (const name of ['..', '../', './/', path.join(workdir, 'abs')]) {
            await expect(inPlace(workdir, name)).rejects.toThrow(
                /Invalid project name/,
            )
        }
        expect(await fs.readdir(workdir)).toEqual([])
    })
})

describe('projectNameFromDir', () => {
    it.each([
        ['/x/My Site', 'my-site'],
        ['/x/Bäckerei Müller', 'backerei-muller'],
        ['/x/.hidden', 'hidden'],
        ['/x/--a  b--', 'a-b'],
        ['/x/site.v2_final', 'site.v2_final'],
        ['/x/___', 'nera-site'],
        ['/x/Straße', 'strasse'],
        ['/x/Ærø Øl', 'aero-ol'],
        ['/x/node_modules', 'nera-site'],
        ['/x/favicon.ico', 'nera-site'],
    ])('%s → %s', (dir, expected) => {
        expect(projectNameFromDir(dir)).toBe(expected)
        expect(validateProjectName(expected)).toBe(expected)
    })

    it('caps the name at npm\'s 214 characters, without a trailing dash', () => {
        const name = projectNameFromDir(`/x/${'a'.repeat(213)} b`)
        expect(name).toBe('a'.repeat(213))
        expect(projectNameFromDir(`/x/${'b'.repeat(300)}`)).toHaveLength(214)
    })
})

describe('scaffoldProject next steps', () => {
    const nextSteps = async (name, options) => {
        const logs = []
        const spy = vi
            .spyOn(console, 'log')
            .mockImplementation((m) => logs.push(m))
        try {
            await scaffoldProject(name, { cwd: workdir, ...options })
        } finally {
            spy.mockRestore()
        }
        return logs.find((m) => m.startsWith('👉 Next steps:'))
    }

    it('names cd, npm install and npm run dev for a new folder', async () => {
        expect(await nextSteps('my-site', { install: false })).toBe(
            '👉 Next steps:\n  cd my-site\n  npm install\n  npm run dev\n',
        )
    })

    it('leaves out cd in place', async () => {
        const dir = path.join(workdir, 'here')
        await fs.mkdir(dir)
        expect(await nextSteps('.', { cwd: dir, install: false })).toBe(
            '👉 Next steps:\n  npm install\n  npm run dev\n',
        )
    })

    it('never tells the user to run a global nera', async () => {
        expect(await nextSteps('x', { install: false })).not.toMatch(
            /^\s+nera /m,
        )
    })
})

const STARTERS = [
    'theme/views/layouts/layout.pug',
    'theme/views/pages/default.pug',
]

const read = (target, rel) => fs.readFile(path.join(target, rel), 'utf-8')

describe('scaffoldProject with a theme', () => {
    it('marks the starter templates when no theme is given', async () => {
        const target = await scaffoldProject('plain', {
            cwd: workdir,
            install: false,
        })
        for (const rel of STARTERS) {
            const firstLine = (await read(target, rel)).split('\n')[0]
            expect(firstLine).toContain('nera:scaffold-default')
        }
        expect(await read(target, 'config/app.yaml')).not.toMatch(/^theme:/m)
    })

    it('leaves the starters out so they cannot hide the theme', async () => {
        const target = await scaffoldProject('themed', {
            cwd: workdir,
            install: false,
            theme: 'example',
        })
        for (const rel of STARTERS) {
            expect(fssync.existsSync(path.join(target, rel))).toBe(false)
        }
        // The rest of the scaffold is still there.
        for (const rel of ['pages/index.md', 'pages/imprint.md', 'pages/privacy.md', 'theme/assets/.gitkeep']) {
            expect(fssync.existsSync(path.join(target, rel))).toBe(true)
        }
    })

    it('hints that the legal placeholders need a link from the theme, only with --theme', async () => {
        const logs = []
        const spy = vi.spyOn(console, 'log').mockImplementation((m) => logs.push(m))
        try {
            const themed = await scaffoldProject('themed', {
                cwd: workdir,
                install: false,
                theme: 'example',
            })
            expect(fssync.existsSync(path.join(themed, 'pages/imprint.md'))).toBe(true)
            expect(fssync.existsSync(path.join(themed, 'pages/privacy.md'))).toBe(true)
            const using = logs.findIndex((l) => l.includes('Using theme "example"'))
            expect(using).toBeGreaterThanOrEqual(0)
            expect(logs[using + 1]).toMatch(/imprint\.md and pages\/privacy\.md are placeholders/)
            expect(logs[using + 1]).toContain('legal-imprint-link and legal-privacy-link')

            logs.length = 0
            await scaffoldProject('plain', { cwd: workdir, install: false })
            expect(logs.some((l) => l.includes('are placeholders'))).toBe(false)
        } finally {
            spy.mockRestore()
        }
    })

    it('sets theme: in app.yaml and keeps the existing config', async () => {
        const target = await scaffoldProject('themed', {
            cwd: workdir,
            install: false,
            theme: 'example',
        })
        const yaml = await read(target, 'config/app.yaml')
        expect(yaml).toMatch(/^theme: example$/m)
        expect(yaml).toMatch(/^name: My Nera Site$/m)
        expect(yaml).toMatch(/^translations:$/m)
    })

    it('adds the theme package as a dependency', async () => {
        const target = await scaffoldProject('themed', {
            cwd: workdir,
            install: false,
            theme: 'example',
        })
        const pkg = JSON.parse(await read(target, 'package.json'))
        expect(pkg.dependencies).toEqual({
            '@nera-static/nera': OWN_RANGE,
            '@nera-static/theme-example': 'latest',
        })
        expect(pkg.overrides).toEqual(JS_BEAUTIFY_OVERRIDES)
    })

    it('adds no dependency for a local theme path', async () => {
        const target = await scaffoldProject('local', {
            cwd: workdir,
            install: false,
            theme: './my-theme',
        })
        const pkg = JSON.parse(await read(target, 'package.json'))
        expect(Object.keys(pkg.dependencies)).toEqual(['@nera-static/nera'])
        expect(await read(target, 'config/app.yaml')).toMatch(
            /^theme: \.\/my-theme$/m,
        )
    })

    it('rejects an invalid theme before creating anything', async () => {
        await expect(
            scaffoldProject('bad', {
                cwd: workdir,
                install: false,
                theme: 'foo; rm -rf /',
            }),
        ).rejects.toThrow(/Invalid theme/)
        expect(fssync.existsSync(path.join(workdir, 'bad'))).toBe(false)
    })
})

describe('scaffoldProject agent instructions (AGENTS.md, CLAUDE.md)', () => {
    // `nera update` will split AGENTS.md on this line (ROADMAP-ai.md L1).
    const SITE_NOTES_MARKER = '<!-- nera:site-notes'

    const modes = {
        'a new folder': () =>
            scaffoldProject('plain', { cwd: workdir, install: false }),
        'a new folder with --theme': () =>
            scaffoldProject('themed', {
                cwd: workdir,
                install: false,
                theme: 'example',
            }),
        'the current folder': async () => {
            const dir = path.join(workdir, 'here')
            await fs.mkdir(dir)
            return scaffoldProject('.', { cwd: dir, install: false })
        },
    }

    for (const [mode, scaffold] of Object.entries(modes)) {
        it(`writes both files into ${mode}`, async () => {
            const target = await scaffold()
            expect(await read(target, 'CLAUDE.md')).toBe('@AGENTS.md\n')
            expect(await read(target, 'AGENTS.md')).toBe(
                await read(templateDir(), 'AGENTS.md'),
            )
        })
    }

    // ROADMAP-ai.md L1 says "at most ~120 lines"; the --json bullet (L3)
    // took the file to 124, the `nera new` bullet (L5) to 127, the
    // `nera publish` caveat (L6) to 129, which its GitHub Pages text kept,
    // and the Netlify target with its deploy budget (L6, 1.20.0) to 133.
    it('keeps AGENTS.md within 133 lines', async () => {
        const lines = (await read(templateDir(), 'AGENTS.md')).split('\n')
        expect(lines.at(-1)).toBe('')
        expect(lines.length - 1).toBeLessThanOrEqual(133)
    })

    it('links the docs, llms.txt and llms-full.txt', async () => {
        const text = await read(templateDir(), 'AGENTS.md')
        expect(text).toContain('https://nera.js.org')
        expect(text).toContain('https://nera.js.org/llms.txt')
        expect(text).toContain('https://nera.js.org/llms-full.txt')
    })

    it('ends with the owner\'s section, the marker directly above it', async () => {
        const lines = (await read(templateDir(), 'AGENTS.md')).split('\n')
        const markers = lines.filter((l) => l.includes(SITE_NOTES_MARKER))
        expect(markers).toHaveLength(1)
        expect(markers[0]).toMatch(/^<!-- nera:site-notes .* -->$/)

        const headings = lines.filter((l) => l.startsWith('## '))
        expect(headings.at(-1)).toBe('## Notes for this site')
        const at = lines.indexOf(markers[0])
        expect(lines[at + 1]).toBe('## Notes for this site')
    })

    it('names only commands and folders that exist today', async () => {
        const text = await read(templateDir(), 'AGENTS.md')
        // `nera publish` deploys to GitHub Pages (the default) or Netlify
        // (L6); the file must say that it waits for the owner's sign-in, name
        // the Netlify target with its deploy budget, and must not say that no
        // target is available.
        expect(text).toMatch(/`npx nera publish --yes` for GitHub Pages/)
        expect(text).toMatch(/it waits for the site owner to enter the GitHub sign-in code/)
        expect(text).toMatch(/`npx nera publish --yes --target netlify` deploys to Netlify/)
        expect(text).toMatch(/about 20 deploys a month/)
        expect(text).not.toMatch(/No publish target/)
        expect(text).not.toMatch(/(^|[^/])\bplugins\/<name>/m)
    })
})

describe('scaffoldProject Nera skill (.agents/skills/nera, .claude/skills/nera)', () => {
    const modes = {
        'a new folder': () =>
            scaffoldProject('plain', { cwd: workdir, install: false }),
        'a new folder with --theme': () =>
            scaffoldProject('themed', {
                cwd: workdir,
                install: false,
                theme: 'example',
            }),
        'the current folder': async () => {
            const dir = path.join(workdir, 'here')
            await fs.mkdir(dir)
            return scaffoldProject('.', { cwd: dir, install: false })
        },
    }

    for (const [mode, scaffold] of Object.entries(modes)) {
        it(`copies the skill into both folders of ${mode}`, async () => {
            const target = await scaffold()
            const expected = listFiles(skillSourceDir())
            expect(expected).toContain('SKILL.md')
            for (const folder of ['.agents/skills/nera', '.claude/skills/nera']) {
                const dir = path.join(target, folder)
                expect(listFiles(dir)).toEqual(expected)
                for (const file of expected) {
                    expect(await read(dir, file)).toBe(await read(skillSourceDir(), file))
                }
            }
        })
    }

    it('keeps the user\'s .claude settings when scaffolding in place', async () => {
        const dir = path.join(workdir, 'here')
        await fs.mkdir(path.join(dir, '.claude'), { recursive: true })
        await fs.writeFile(path.join(dir, '.claude', 'settings.json'), '{}\n')
        await scaffoldProject('.', { cwd: dir, install: false })

        expect(await read(dir, '.claude/settings.json')).toBe('{}\n')
        expect(fssync.existsSync(path.join(dir, '.claude/skills/nera/SKILL.md'))).toBe(true)
    })

    it('says so, and the .gitignore does not hide the skill', async () => {
        const log = vi.spyOn(console, 'log').mockImplementation(() => {})
        const target = await scaffoldProject('said', { cwd: workdir, install: false })
        const output = log.mock.calls.map((c) => c.join(' ')).join('\n')
        log.mockRestore()

        expect(output).toContain(
            '✓ Added the Nera skill for AI assistants (.agents/skills/nera, .claude/skills/nera)',
        )
        const ignored = (await read(target, '.gitignore')).split('\n').map((l) => l.trim())
        for (const line of ignored) {
            expect(line).not.toMatch(/^\/?\.(agents|claude)\b|^skills\b|^\.\*/)
        }
    })
})

describe('validateThemeSpec', () => {
    it('accepts the three forms core accepts', () => {
        for (const spec of ['example', '@acme/my-theme', './my-theme', '../t', '.']) {
            expect(validateThemeSpec(spec)).toBe(spec)
        }
    })

    it('rejects empty and unsafe values', () => {
        for (const spec of ['', 'a b', '-x', '/abs/path', 'Example', '@acme']) {
            expect(() => validateThemeSpec(spec)).toThrow(/Invalid theme/)
        }
    })
})

describe('parseNewArgs', () => {
    it('reads --theme <spec> without taking it for the project name', () => {
        expect(parseNewArgs(['--theme', 'example', 'site'])).toEqual({
            projectName: 'site',
            theme: 'example',
            yes: false,
            install: true,
        })
    })

    it('reads --theme=<spec> and --no-install', () => {
        expect(parseNewArgs(['site', '--theme=example', '--no-install'])).toEqual({
            projectName: 'site',
            theme: 'example',
            yes: false,
            install: false,
        })
    })

    it('leaves theme undefined when not given', () => {
        expect(parseNewArgs(['site']).theme).toBeUndefined()
    })

    it('reads --starter, --name and --lang in both forms, and --yes', () => {
        expect(
            parseNewArgs(['site', '--starter', 'blank', '--name', 'Brot & Zeit', '--lang', 'de', '--yes']),
        ).toEqual({
            projectName: 'site',
            starter: 'blank',
            name: 'Brot & Zeit',
            lang: 'de',
            yes: true,
            install: true,
        })
        expect(
            parseNewArgs(['--starter=./s', '--name=A=B', '--lang=pt-BR', 'site']),
        ).toEqual({
            projectName: 'site',
            starter: './s',
            name: 'A=B',
            lang: 'pt-BR',
            yes: false,
            install: true,
        })
    })

    it('reads --variant in both forms without taking it for the project name', () => {
        expect(parseNewArgs(['--starter', 'business', '--variant', 'werkbank', 'shop'])).toEqual({
            projectName: 'shop',
            starter: 'business',
            variant: 'werkbank',
            yes: false,
            install: true,
        })
        expect(parseNewArgs(['shop', '--variant=tresen']).variant).toBe('tresen')
        // A trailing flag without a value gives '', which validateVariantId refuses.
        expect(parseNewArgs(['shop', '--variant']).variant).toBe('')
    })

    it('leaves the new options undefined when not given', () => {
        const parsed = parseNewArgs(['site'])
        expect(parsed.variant).toBeUndefined()
        expect(parsed.starter).toBeUndefined()
        expect(parsed.name).toBeUndefined()
        expect(parsed.lang).toBeUndefined()
    })
})

describe('setAppValue', () => {
    const yaml = '# top\nlang: en\nname: My Nera Site\n\ntranslations:\n  en:\n    name: nested\n'

    it('replaces the top-level line and keeps everything else', () => {
        expect(setAppValue(yaml, 'name', '"Brot & Zeit"')).toBe(
            '# top\nlang: en\nname: "Brot & Zeit"\n\ntranslations:\n  en:\n    name: nested\n',
        )
        expect(setAppValue(yaml, 'lang', 'de')).toBe(yaml.replace('lang: en', 'lang: de'))
    })

    it('appends the line when there is none', () => {
        expect(setAppValue('robots: none', 'lang', 'de')).toBe('robots: none\nlang: de\n')
        expect(setAppValue('', 'lang', 'de')).toBe('\nlang: de\n')
    })

    it('treats $ in the value literally', () => {
        expect(setAppValue('name: x\n', 'name', '"$& $1"')).toBe('name: "$& $1"\n')
    })
})

describe('addLangTranslations', () => {
    const yaml =
        'lang: de\n\ntranslations:\n  en:\n    a: A # note\n\n    b: B\n  fr:\n    a: Ah\n\nrobots: none\n'

    it('copies the old language entry to the end of the block', () => {
        expect(addLangTranslations(yaml, 'en', 'de')).toBe(
            'lang: de\n\ntranslations:\n  en:\n    a: A # note\n\n    b: B\n  fr:\n    a: Ah\n' +
                '  de:\n    a: A # note\n\n    b: B\n\nrobots: none\n',
        )
        expect(YAML.parse(addLangTranslations(yaml, 'fr', 'pt-BR')).translations['pt-BR']).toEqual({
            a: 'Ah',
        })
    })

    it('changes nothing when there is nothing to copy or the entry exists', () => {
        expect(addLangTranslations(yaml, 'en', 'fr')).toBe(yaml)
        expect(addLangTranslations(yaml, 'es', 'de')).toBe(yaml)
        expect(addLangTranslations(yaml, undefined, 'de')).toBe(yaml)
        expect(addLangTranslations('lang: de\n', 'en', 'de')).toBe('lang: de\n')
        const flow = 'translations: { en: { a: A } }\n'
        expect(addLangTranslations(flow, 'en', 'de')).toBe(flow)
    })

    it('handles a block at the end of the file', () => {
        const out = addLangTranslations('translations:\n  en:\n    a: A\n', 'en', 'de')
        expect(YAML.parse(out).translations).toEqual({ en: { a: 'A' }, de: { a: 'A' } })
    })
})

describe('validateSiteName / validateLang', () => {
    it('accepts names and language codes', () => {
        expect(validateSiteName('Brot & Zeit: "Bäckerei" #1')).toBe('Brot & Zeit: "Bäckerei" #1')
        for (const lang of ['en', 'de', 'gsw', 'pt-BR', 'zh-Hant-TW']) {
            expect(validateLang(lang)).toBe(lang)
        }
    })

    it('refuses empty names, control characters and bad codes', () => {
        for (const name of ['', '  ', 'a\nb', 'a\tb', 'a\x00b', 'a\x7fb', 'a\u0085b', undefined]) {
            expect(() => validateSiteName(name)).toThrow(/Invalid site name/)
        }
        for (const lang of ['', 'DE', 'deutsch', 'de_DE', 'e', 'de-', undefined]) {
            expect(() => validateLang(lang)).toThrow(/Invalid language/)
        }
    })
})

const FIXTURE = path.resolve(import.meta.dirname, 'fixtures/starter-minimal')

// Every file under dir, relative to it.
const filesUnder = async (dir) =>
    (await fs.readdir(dir, { recursive: true, withFileTypes: true }))
        .filter((e) => e.isFile())
        .map((e) => path.relative(dir, path.join(e.parentPath, e.name)))
        .sort()

describe('scaffoldProject with --name / --lang, no starter', () => {
    it('sets name and lang, and both round-trip through a YAML parser', async () => {
        const name = 'Brot & Zeit: "Bäckerei" #1'
        const target = await scaffoldProject('named', {
            cwd: workdir,
            install: false,
            name,
            lang: 'de',
        })
        const yaml = await read(target, 'config/app.yaml')
        expect(yaml).toMatch(/^name: "Brot & Zeit: \\"Bäckerei\\" #1"$/m)
        expect(yaml).toMatch(/^lang: de$/m)
        const parsed = YAML.parse(yaml)
        expect(parsed.name).toBe(name)
        expect(parsed.lang).toBe('de')
        // The new language gets a copy of the template's `en` translations,
        // so `t('app_description')` never renders the raw key.
        expect(parsed.translations.en.app_description).toBe('A static site built with Nera')
        expect(parsed.translations.de).toEqual(parsed.translations.en)
    })

    it('leaves translations alone when only the name changes', async () => {
        const target = await scaffoldProject('named', {
            cwd: workdir,
            install: false,
            name: 'Brot & Zeit',
        })
        const yaml = await read(target, 'config/app.yaml')
        expect(Object.keys(YAML.parse(yaml).translations)).toEqual(['en'])
        expect(yaml.split('\n').length).toBe(
            (await read(templateDir(), 'config/app.yaml')).split('\n').length,
        )
    })

    it('rejects a bad --lang or --name before creating anything', async () => {
        await expect(
            scaffoldProject('bad', { cwd: workdir, install: false, lang: 'Deutsch' }),
        ).rejects.toThrow(/Invalid language "Deutsch"/)
        await expect(
            scaffoldProject('bad', { cwd: workdir, install: false, name: '' }),
        ).rejects.toThrow(/Invalid site name/)
        expect(await fs.readdir(workdir)).toEqual([])
    })
})

describe('scaffoldProject with a starter', () => {
    const scaffoldQuiet = async (name, options) => {
        const logs = []
        const spy = vi.spyOn(console, 'log').mockImplementation((...m) => logs.push(m.join(' ')))
        try {
            const target = await scaffoldProject(name, { cwd: workdir, install: false, ...options })
            return { target, logs }
        } finally {
            spy.mockRestore()
        }
    }

    it('lays the starter over the template, starter files winning', async () => {
        const { target } = await scaffoldQuiet('s', { starter: FIXTURE })
        expect(await read(target, 'pages/index.md')).toBe(await read(FIXTURE, 'pages/index.md'))
        expect(await read(target, 'pages/about.md')).toBe(await read(FIXTURE, 'pages/about.md'))
        expect(await read(target, 'config/app.yaml')).toBe(await read(FIXTURE, 'config/app.yaml'))
        expect(await read(target, 'theme/views/pages/about.pug')).toBe(
            await read(FIXTURE, 'theme/views/pages/about.pug'),
        )
        expect(fssync.existsSync(path.join(target, 'theme/assets/css/starter.css'))).toBe(true)
        // The base template's views stay: the starter sets no theme.
        for (const rel of STARTERS) {
            expect(fssync.existsSync(path.join(target, rel))).toBe(true)
        }
    })

    it('copies none of the decoys, and keeps the template\'s AGENTS.md', async () => {
        const { target } = await scaffoldQuiet('s', { starter: FIXTURE })
        expect(fssync.existsSync(path.join(target, 'scripts'))).toBe(false)
        expect(fssync.existsSync(path.join(target, 'README.md'))).toBe(false)
        expect(fssync.existsSync(path.join(target, '.claude/settings.json'))).toBe(false)
        expect(await read(target, 'AGENTS.md')).toBe(await read(templateDir(), 'AGENTS.md'))
        // The skill is still there.
        expect(fssync.existsSync(path.join(target, '.claude/skills/nera/SKILL.md'))).toBe(true)
    })

    it('merges the starter\'s dependencies, never its own nera entry or anything else', async () => {
        const { target } = await scaffoldQuiet('s', { starter: FIXTURE })
        const pkg = JSON.parse(await read(target, 'package.json'))
        const template = JSON.parse(await read(templateDir(), 'package.json'))
        expect(pkg.name).toBe('s')
        expect(pkg.dependencies).toEqual({
            '@nera-static/nera': OWN_RANGE,
            '@nera-static/plugin-navigation': '^1.0.0',
        })
        expect(pkg.devDependencies).toBeUndefined()
        expect(pkg.scripts).toEqual(template.scripts)
        expect(pkg.overrides).toEqual(JS_BEAUTIFY_OVERRIDES)
        expect(Object.keys(pkg.overrides)).toEqual(['js-beautify'])
    })

    it('prints only the starter README\'s First steps after Done, before the next steps', async () => {
        const { logs } = await scaffoldQuiet('s', { starter: FIXTURE })
        const done = logs.indexOf('✅ Done!')
        const next = logs.findIndex((l) => l.startsWith('👉 Next steps:'))
        expect(done).toBeGreaterThan(-1)
        expect(next).toBe(done + 2)
        expect(logs[done + 1]).toBe(
            '\n## First steps\n\nEdit `pages/about.md` to tell visitors who you are.\n\n' +
                '### Then\n\nRun `npm run dev`.\n',
        )
        expect(logs.join('\n')).not.toMatch(/Minimal starter|img\.shields\.io|## License/)
        expect(logs).toContain('  ✓ Applied the "Minimal" starter (nera-starter-minimal)')
    })

    it('prints nothing from a starter README without First steps', async () => {
        const starter = path.join(workdir, 'no-first-steps')
        await fs.cp(FIXTURE, starter, { recursive: true })
        await fs.writeFile(path.join(starter, 'README.md'), '# Starter\n\n## Usage\n\nRead me.\n')
        const { logs } = await scaffoldQuiet('s', { starter })
        const done = logs.indexOf('✅ Done!')
        expect(logs[done + 1]).toMatch(/^👉 Next steps:/)
        expect(logs.join('\n')).not.toContain('Read me.')
    })

    it('applies --name and --lang over the starter\'s config', async () => {
        const { target } = await scaffoldQuiet('s', {
            starter: FIXTURE,
            name: 'Brot & Zeit',
            lang: 'de',
        })
        const yaml = await read(target, 'config/app.yaml')
        expect(yaml).toMatch(/^name: "Brot & Zeit"$/m)
        expect(yaml).toMatch(/^lang: de$/m)
        expect(yaml).toMatch(/^# The minimal starter's site settings\.$/m)
        // The starter's own language (fr) is copied to the new one.
        const parsed = YAML.parse(yaml)
        expect(Object.keys(parsed.translations)).toEqual(['fr', 'en', 'de'])
        expect(parsed.translations.de).toEqual(parsed.translations.fr)
    })

    it('reads a relative local path from cwd', async () => {
        const rel = path.relative(workdir, FIXTURE)
        const spec = rel.startsWith('.') ? rel : `./${rel}`
        const { target } = await scaffoldQuiet('rel', { starter: spec })
        expect(fssync.existsSync(path.join(target, 'pages/about.md'))).toBe(true)
    })

    it('leaves out the scaffold-default views when the starter sets a theme', async () => {
        const themed = path.join(workdir, 'themed-starter')
        await fs.cp(FIXTURE, themed, { recursive: true })
        await fs.appendFile(path.join(themed, 'config/app.yaml'), '\ntheme: example\n')
        const { target } = await scaffoldQuiet('t', { starter: themed })
        for (const rel of STARTERS) {
            expect(fssync.existsSync(path.join(target, rel))).toBe(false)
        }
        // The starter's own view override is copied.
        expect(fssync.existsSync(path.join(target, 'theme/views/pages/about.pug'))).toBe(true)
    })

    it('refuses --starter together with --theme before creating anything', async () => {
        await expect(
            scaffoldProject('x', { cwd: workdir, install: false, starter: FIXTURE, theme: 'example' }),
        ).rejects.toThrow('A starter brings its own theme; use --starter or --theme, not both.')
        expect(await fs.readdir(workdir)).toEqual([])
    })

    it('refuses an invalid starter spec before creating anything', async () => {
        await expect(
            scaffoldProject('x', { cwd: workdir, install: false, starter: 'a b' }),
        ).rejects.toThrow(/Invalid starter "a b"/)
        expect(await fs.readdir(workdir)).toEqual([])
    })

    it('refuses a package that is not a starter and leaves no target folder', async () => {
        const notStarter = path.join(workdir, 'not-starter')
        await fs.mkdir(path.join(notStarter, 'pages'), { recursive: true })
        await fs.writeFile(path.join(notStarter, 'package.json'), '{"name":"plain"}')
        await expect(
            scaffoldProject('x', { cwd: workdir, install: false, starter: './not-starter' }),
        ).rejects.toThrow('"./not-starter" is not a Nera starter: its package.json has no `nera.starter` field.')
        expect(fssync.existsSync(path.join(workdir, 'x'))).toBe(false)
    })

    it('removes the folder it created when a later step fails', async () => {
        const broken = path.join(workdir, 'broken')
        await fs.cp(FIXTURE, broken, { recursive: true })
        // A config file where the site has a folder makes the copy fail.
        await fs.rm(path.join(broken, 'pages'), { recursive: true })
        await fs.writeFile(path.join(broken, 'pages'), 'not a folder')
        await expect(scaffoldQuiet('x', { starter: './broken' })).rejects.toThrow()
        expect(fssync.existsSync(path.join(workdir, 'x'))).toBe(false)
    })

    it('in place, lists what was written when a later step fails', async () => {
        const broken = path.join(workdir, 'broken')
        await fs.cp(FIXTURE, broken, { recursive: true })
        await fs.rm(path.join(broken, 'pages'), { recursive: true })
        await fs.writeFile(path.join(broken, 'pages'), 'not a folder')
        const here = path.join(workdir, 'here')
        await fs.mkdir(here)
        const logs = vi.spyOn(console, 'log').mockImplementation(() => {})
        try {
            await expect(
                scaffoldProject('.', { cwd: here, install: false, starter: '../broken' }),
            ).rejects.toThrow(/Already written to the current folder: .*package\.json.*Remove them/)
        } finally {
            logs.mockRestore()
        }
    })

    it('fetches a package starter through the injected fetchStarter and cleans up', async () => {
        const tmp = await fs.mkdtemp(path.join(workdir, 'pack-'))
        const dir = path.join(tmp, 'package')
        await fs.cp(FIXTURE, dir, { recursive: true })
        const cleanup = vi.fn(() => fs.rm(tmp, { recursive: true, force: true }))
        const fetchStarter = vi.fn(async () => ({ dir, cleanup }))

        const { target } = await scaffoldQuiet('pkg', { starter: 'blank', fetchStarter })

        expect(fetchStarter).toHaveBeenCalledWith('blank', {
            cwd: workdir,
            log: expect.any(Function),
            env: process.env,
            signal: undefined,
        })
        expect(cleanup).toHaveBeenCalledOnce()
        expect(fssync.existsSync(tmp)).toBe(false)
        expect(fssync.existsSync(path.join(target, 'pages/about.md'))).toBe(true)
    })

    it('cleans up the download when the package is no starter', async () => {
        const tmp = await fs.mkdtemp(path.join(workdir, 'pack-'))
        await fs.writeFile(path.join(tmp, 'package.json'), '{"name":"@nera-static/theme-x"}')
        const cleanup = vi.fn(() => fs.rm(tmp, { recursive: true, force: true }))
        await expect(
            scaffoldProject('pkg', {
                cwd: workdir,
                install: false,
                starter: '@nera-static/theme-x',
                fetchStarter: async () => ({ dir: tmp, cleanup }),
            }),
        ).rejects.toThrow(/is not a Nera starter/)
        expect(cleanup).toHaveBeenCalledOnce()
        expect(fssync.existsSync(path.join(workdir, 'pkg'))).toBe(false)
    })
})

const VARIANTS = path.resolve(import.meta.dirname, 'fixtures/starter-variants')

describe('createSite with starter variants', () => {
    // A download stub over a fixture: the fixture itself, and a cleanup spy.
    const stubFetch = (dir = VARIANTS) => {
        const cleanup = vi.fn(async () => {})
        return { cleanup, fetchStarter: vi.fn(async () => ({ dir, cleanup })) }
    }
    const create = (projectName, options) =>
        createSite(projectName, { cwd: workdir, install: false, log: () => {}, ...options })
    const deps = async (target) =>
        JSON.parse(await read(target, 'package.json')).dependencies

    it('lays variant b over the shared files, with b\'s dependencies and no scaffold views', async () => {
        const { fetchStarter, cleanup } = stubFetch()
        const { dir } = await create('site', { starter: 'variants', variant: 'b', fetchStarter })

        expect(await read(dir, 'pages/index.md')).toBe(await read(VARIANTS, 'variants/b/pages/index.md'))
        expect(await read(dir, 'pages/menu.md')).toBe(await read(VARIANTS, 'variants/b/pages/menu.md'))
        expect(await read(dir, 'pages/imprint.md')).toBe(await read(VARIANTS, 'pages/imprint.md'))
        expect(await read(dir, 'config/navigation.yaml')).toBe(await read(VARIANTS, 'config/navigation.yaml'))
        expect(await read(dir, 'config/app.yaml')).toBe(await read(VARIANTS, 'variants/b/config/app.yaml'))
        expect(fssync.existsSync(path.join(dir, 'pages/about.md'))).toBe(false)
        expect(fssync.existsSync(path.join(dir, 'variants'))).toBe(false)
        // b's config/app.yaml sets a theme: the scaffold-default views go.
        for (const rel of STARTERS) {
            expect(fssync.existsSync(path.join(dir, rel))).toBe(false)
        }
        expect(await deps(dir)).toEqual({
            '@nera-static/nera': OWN_RANGE,
            '@nera-static/plugin-beta': '^3.0.0',
            '@nera-static/plugin-navigation': '^1.0.0',
            '@nera-static/theme-beta': '^2.0.0',
        })
        expect(cleanup).toHaveBeenCalledOnce()
    })

    it('gives the default variant a without `variant`, keeping the scaffold views', async () => {
        const { fetchStarter, cleanup } = stubFetch()
        const { dir, firstSteps } = await create('site', { starter: 'variants', fetchStarter })

        expect(await read(dir, 'pages/index.md')).toBe(await read(VARIANTS, 'pages/index.md'))
        expect(await read(dir, 'pages/about.md')).toBe(await read(VARIANTS, 'variants/a/pages/about.md'))
        expect(await read(dir, 'config/app.yaml')).toBe(await read(VARIANTS, 'variants/a/config/app.yaml'))
        expect(fssync.existsSync(path.join(dir, 'pages/menu.md'))).toBe(false)
        for (const rel of STARTERS) {
            expect(fssync.existsSync(path.join(dir, rel))).toBe(true)
        }
        expect(await deps(dir)).toEqual({
            '@nera-static/nera': OWN_RANGE,
            '@nera-static/plugin-navigation': '^1.0.0',
            '@nera-static/theme-alpha': '^1.0.0',
        })
        // a has no README of its own: the root's First steps.
        expect(firstSteps).toMatch(/Edit `pages\/imprint\.md`/)
        expect(cleanup).toHaveBeenCalledOnce()
    })

    it('asks chooseVariant with { label, variants, default } when no variant is given', async () => {
        const { fetchStarter } = stubFetch()
        const chooseVariant = vi.fn(async () => 'b')
        const { dir } = await create('site', { starter: 'variants', fetchStarter, chooseVariant })

        const manifest = JSON.parse(await read(VARIANTS, 'package.json')).nera.starter
        expect(chooseVariant).toHaveBeenCalledOnce()
        expect(chooseVariant).toHaveBeenCalledWith({
            label: 'Variants',
            variants: manifest.variants,
            default: 'a',
        })
        expect(fssync.existsSync(path.join(dir, 'pages/menu.md'))).toBe(true)
    })

    it('does not call chooseVariant when `variant` is given or the starter has none', async () => {
        const chooseVariant = vi.fn(async () => 'a')
        await create('given', { starter: 'variants', variant: 'b', ...stubFetch(), chooseVariant })
        await create('plain', { starter: 'minimal', ...stubFetch(FIXTURE), chooseVariant })
        expect(chooseVariant).not.toHaveBeenCalled()
        expect(fssync.existsSync(path.join(workdir, 'plain/pages/about.md'))).toBe(true)
    })

    it.each([
        ['an unknown variant', { starter: 'variants', variant: 'zzz' }, VARIANTS,
            /The starter "Variants" has no variant "zzz"\. Choose one of: a, b\./],
        ['a variant for a starter without variants', { starter: 'minimal', variant: 'b' }, FIXTURE,
            /This starter has no variants; leave out --variant\./],
        ['an unknown id from chooseVariant', { starter: 'variants', chooseVariant: async () => 'zzz' },
            VARIANTS, /has no variant "zzz"\. Choose one of: a, b\./],
        ['a cancelled chooseVariant', {
            starter: 'variants',
            chooseVariant: async () => { throw new Error('Cancelled') },
        }, VARIANTS, /^Cancelled$/],
    ])('refuses %s after the download, writing nothing and cleaning up', async (_, options, dir, message) => {
        const { fetchStarter, cleanup } = stubFetch(dir)
        await expect(create('site', { ...options, fetchStarter })).rejects.toThrow(message)
        expect(cleanup).toHaveBeenCalledOnce()
        expect(await fs.readdir(workdir)).toEqual([])
    })

    it('leaves the current folder untouched for an unknown variant (`nera new .`)', async () => {
        await fs.writeFile(path.join(workdir, 'AGENTS.md'), '# mine\n')
        const { fetchStarter, cleanup } = stubFetch()
        await expect(
            create('.', { starter: 'variants', variant: 'zzz', fetchStarter }),
        ).rejects.toThrow(/has no variant "zzz"/)
        expect(cleanup).toHaveBeenCalledOnce()
        expect(await fs.readdir(workdir)).toEqual(['AGENTS.md'])
        expect(await read(workdir, 'AGENTS.md')).toBe('# mine\n')
    })

    it.each([
        ['without a starter', { variant: 'b' }, /--variant needs --starter/],
        ['with a malformed id', { starter: 'variants', variant: 'B!' }, /Invalid variant "B!"/],
    ])('refuses a variant %s before the npm probe and the download', async (_, options, message) => {
        const { fetchStarter } = stubFetch()
        const execNpm = vi.fn()
        await expect(
            create('site', { ...options, install: true, execNpm, fetchStarter }),
        ).rejects.toThrow(message)
        expect(execNpm).not.toHaveBeenCalled()
        expect(fetchStarter).not.toHaveBeenCalled()
        expect(await fs.readdir(workdir)).toEqual([])
    })
})

describe('scaffoldProject without a starter or flags', () => {
    it('matches the template file for file (today\'s behaviour)', async () => {
        const target = await scaffoldProject('plain', { cwd: workdir, install: false })
        const files = (await filesUnder(target)).filter((f) => !/^\.(agents|claude)\//.test(f))
        const template = (await filesUnder(templateDir())).map((f) =>
            f === '_gitignore' ? '.gitignore' : f,
        ).sort()
        expect(files).toEqual(template)
        for (const rel of template.filter((f) => f !== 'package.json')) {
            const src = rel === '.gitignore' ? '_gitignore' : rel
            expect(await read(target, rel)).toBe(await read(templateDir(), src))
        }
    })
})

describe('the npm check before installing', () => {
    // A stand-in for execFileSync('npm', …): answers `--version` with
    // `version` (or throws when it is an Error) and records every call.
    const fakeNpm = (version) =>
        vi.fn((args) => {
            if (args[0] !== '--version') return null
            if (version instanceof Error) throw version
            return `${version}\n`
        })

    it('reads the version, or null when npm cannot be run or answers nonsense', async () => {
        expect(await probeNpmVersion(fakeNpm('10.9.0'))).toBe('10.9.0')
        expect(await probeNpmVersion(fakeNpm(new Error('spawn npm ENOENT')))).toBe(null)
        expect(await probeNpmVersion(fakeNpm('oops'))).toBe(null)
        expect(await probeNpmVersion(async () => '11.6.2\n')).toBe('11.6.2')
    })

    it('passes env and signal to npm --version, and rejects on an abort', async () => {
        const execNpm = fakeNpm('10.9.0')
        const env = { PATH: '/shim' }
        const controller = new AbortController()
        await probeNpmVersion(execNpm, { env, signal: controller.signal })
        expect(execNpm).toHaveBeenCalledWith(['--version'], {
            stdio: ['ignore', 'pipe', 'ignore'],
            env,
            signal: controller.signal,
        })

        const reason = new Error('stop')
        const aborting = vi.fn(() => {
            controller.abort(reason)
            throw reason
        })
        await expect(probeNpmVersion(aborting, { signal: controller.signal })).rejects.toBe(reason)
    })

    it('refuses npm below 10.9.0 and lets 10.9.0, 10.10 and 11 through', () => {
        for (const v of ['10.8.2', '10.8.99', '9.9.9', '8.19.4']) {
            expect(() => assertNpmCanInstall(v)).toThrow(`npm ${v} cannot install`)
        }
        for (const v of ['10.9.0', '10.9.4', '10.10.0', '11.0.0', '11.6.2', null]) {
            expect(() => assertNpmCanInstall(v)).not.toThrow()
        }
    })

    it('with npm 10.8.2, names the fix and creates nothing', async () => {
        const execNpm = fakeNpm('10.8.2')
        await expect(
            scaffoldProject('old-npm', { cwd: workdir, execNpm }),
        ).rejects.toThrow(/Node\.js 22\.12 or later.*npm i -g npm@10\.9/)
        expect(fssync.existsSync(path.join(workdir, 'old-npm'))).toBe(false)
        expect(execNpm.mock.calls.map(([args]) => args)).toEqual([['--version']])
    })

    it('with npm 10.9.0, scaffolds and installs', async () => {
        const execNpm = fakeNpm('10.9.0')
        const log = vi.spyOn(console, 'log').mockImplementation(() => {})
        try {
            const target = await scaffoldProject('new-npm', { cwd: workdir, execNpm })
            expect(fssync.existsSync(path.join(target, 'package.json'))).toBe(true)
            expect(execNpm).toHaveBeenLastCalledWith(['install'], {
                cwd: target,
                stdio: 'inherit',
                env: process.env,
                signal: undefined,
            })
        } finally {
            log.mockRestore()
        }
    })

    it('goes ahead when the version cannot be read', async () => {
        const execNpm = fakeNpm(new Error('spawn npm ENOENT'))
        const log = vi.spyOn(console, 'log').mockImplementation(() => {})
        try {
            await scaffoldProject('no-npm', { cwd: workdir, execNpm })
            expect(execNpm).toHaveBeenLastCalledWith(['install'], expect.anything())
        } finally {
            log.mockRestore()
        }
    })

    it('does not run npm at all with --no-install', async () => {
        const execNpm = fakeNpm('10.8.2')
        const log = vi.spyOn(console, 'log').mockImplementation(() => {})
        try {
            await scaffoldProject('offline', { cwd: workdir, install: false, execNpm })
        } finally {
            log.mockRestore()
        }
        expect(execNpm).not.toHaveBeenCalled()
        expect(fssync.existsSync(path.join(workdir, 'offline'))).toBe(true)
    })
})

// The children run async (spawn), so a host's event loop keeps running, and
// `env` and `signal` reach them. A shell-script `npm` on the PATH of the
// passed `env` stands in for the real one: the default execNpm is used.
describe.skipIf(process.platform === 'win32')('createSite with env and signal', () => {
    const FAKE_NPM = [
        '#!/bin/sh',
        'echo "$1 $NERA_TEST_MARK" >> "$NERA_TEST_LOG"',
        'case "$1" in',
        '    --version) echo 10.9.0 ;;',
        '    install)',
        '        [ -n "$NERA_TEST_FAIL" ] && exit 1',
        '        exec sleep "$NERA_TEST_SLEEP" ;;',
        'esac',
        '',
    ].join('\n')

    let npmLog
    const fakeNpmEnv = async (extra = {}) => {
        const bin = path.join(workdir, 'bin')
        await fs.mkdir(bin, { recursive: true })
        await fs.writeFile(path.join(bin, 'npm'), FAKE_NPM, { mode: 0o755 })
        npmLog = path.join(workdir, 'npm.log')
        return {
            ...process.env,
            PATH: `${bin}${path.delimiter}${process.env.PATH}`,
            NERA_TEST_LOG: npmLog,
            NERA_TEST_MARK: 'from-env',
            NERA_TEST_SLEEP: '0.5',
            ...extra,
        }
    }

    // Aborts `controller` shortly after the install has started.
    const abortOnInstall = (controller) => (line) => {
        if (line === '📦 Installing dependencies...') setTimeout(() => controller.abort(), 100)
    }

    it('keeps a host timer ticking during the install, and env reaches probe and install', async () => {
        const env = await fakeNpmEnv()
        let ticks = 0
        const timer = setInterval(() => ticks++, 10)
        try {
            const { dir } = await createSite('slow', {
                cwd: workdir,
                env,
                stdio: 'ignore',
                log: () => {},
            })
            expect(fssync.existsSync(path.join(dir, 'package.json'))).toBe(true)
        } finally {
            clearInterval(timer)
        }
        // A blocking install would freeze the timer for the 0.5 s sleep.
        expect(ticks).toBeGreaterThanOrEqual(20)
        expect((await fs.readFile(npmLog, 'utf-8')).trim().split('\n')).toEqual([
            '--version from-env',
            'install from-env',
        ])
    })

    it('an abort during the install kills npm and removes the new folder', async () => {
        const env = await fakeNpmEnv({ NERA_TEST_SLEEP: '10' })
        const controller = new AbortController()
        const started = Date.now()
        await expect(
            createSite('aborted', {
                cwd: workdir,
                env,
                stdio: 'ignore',
                signal: controller.signal,
                log: abortOnInstall(controller),
            }),
        ).rejects.toMatchObject({ name: 'AbortError' })
        expect(Date.now() - started).toBeLessThan(5000)
        expect(fssync.existsSync(path.join(workdir, 'aborted'))).toBe(false)
    })

    it('an abort during the install in place removes nothing and names what was written', async () => {
        const env = await fakeNpmEnv({ NERA_TEST_SLEEP: '10' })
        const dir = path.join(workdir, 'here')
        await fs.mkdir(dir)
        await fs.writeFile(path.join(dir, 'AGENTS.md'), '# mine\n')
        const controller = new AbortController()
        const err = await createSite('.', {
            cwd: dir,
            env,
            stdio: 'ignore',
            signal: controller.signal,
            log: abortOnInstall(controller),
        }).catch((e) => e)

        expect(err).toBe(controller.signal.reason)
        expect(err.name).toBe('AbortError')
        expect(err.message).toMatch(/^This operation was aborted\. Already written to the current folder: /)
        expect(err.message).toMatch(/: .*package\.json.*Remove them before running `nera new \.` again\.$/)
        expect(err.message).not.toMatch(/AGENTS\.md/)
        expect(await read(dir, 'AGENTS.md')).toBe('# mine\n')
        expect(fssync.existsSync(path.join(dir, 'package.json'))).toBe(true)
    })

    it('a failed install, without an abort, keeps the folder', async () => {
        const env = await fakeNpmEnv({ NERA_TEST_FAIL: '1' })
        await expect(
            createSite('failed', { cwd: workdir, env, stdio: 'ignore', log: () => {} }),
        ).rejects.toThrow(/Command failed: npm install \(exit code 1\)/)
        expect(fssync.existsSync(path.join(workdir, 'failed', 'package.json'))).toBe(true)
    })

    it('an abort before the start rejects with its reason, runs nothing and writes nothing', async () => {
        const controller = new AbortController()
        const reason = new Error('stop')
        controller.abort(reason)
        const execNpm = vi.fn()
        const fetchStarter = vi.fn()
        await expect(
            createSite('never', {
                cwd: workdir,
                starter: 'blank',
                signal: controller.signal,
                execNpm,
                fetchStarter,
                log: () => {},
            }),
        ).rejects.toBe(reason)
        expect(execNpm).not.toHaveBeenCalled()
        expect(fetchStarter).not.toHaveBeenCalled()
        expect(fssync.existsSync(path.join(workdir, 'never'))).toBe(false)
    })

    it('an abort while copying removes the new folder and still cleans up the starter', async () => {
        const controller = new AbortController()
        const tmp = await fs.mkdtemp(path.join(workdir, 'pack-'))
        await fs.cp(FIXTURE, path.join(tmp, 'package'), { recursive: true })
        const cleanup = vi.fn(() => fs.rm(tmp, { recursive: true, force: true }))
        await expect(
            createSite('copying', {
                cwd: workdir,
                install: false,
                starter: 'blank',
                signal: controller.signal,
                fetchStarter: async () => ({ dir: path.join(tmp, 'package'), cleanup }),
                log: (line) => {
                    if (line.startsWith('📦 Creating')) controller.abort()
                },
            }),
        ).rejects.toMatchObject({ name: 'AbortError' })
        expect(fssync.existsSync(path.join(workdir, 'copying'))).toBe(false)
        expect(cleanup).toHaveBeenCalledOnce()
    })
})

// The API path (ROADMAP-ai.md slice 8): with an injected `log` and `stdio`,
// createSite writes nothing to stdout, on every branch that has a message.
describe('createSite with an injected log', () => {
    let stdoutWrite
    let consoleLog
    beforeEach(() => {
        stdoutWrite = vi.spyOn(process.stdout, 'write')
        consoleLog = vi.spyOn(console, 'log')
    })
    afterEach(() => {
        stdoutWrite.mockRestore()
        consoleLog.mockRestore()
    })

    const API_STDIO = ['ignore', 2, 2]

    it('with a theme, --name/--lang and install: lines in log, npm gets the stdio', async () => {
        const lines = []
        const execNpm = vi.fn((args) => (args[0] === '--version' ? '10.9.0\n' : ''))
        const result = await createSite('themed', {
            cwd: workdir,
            theme: 'example',
            name: 'Brot & Zeit',
            lang: 'de',
            log: (line) => lines.push(line),
            stdio: API_STDIO,
            execNpm,
        })

        expect(stdoutWrite).not.toHaveBeenCalled()
        expect(consoleLog).not.toHaveBeenCalled()
        expect(result).toEqual({ dir: path.join(workdir, 'themed'), firstSteps: null })
        expect(execNpm).toHaveBeenLastCalledWith(['install', '@nera-static/theme-example'], {
            cwd: result.dir,
            stdio: API_STDIO,
            env: process.env,
            signal: undefined,
        })
        expect(lines[0]).toBe(`📦 Creating a new Nera site in ${result.dir}...`)
        expect(lines).toEqual(
            expect.arrayContaining([
                '  ✓ Configured project as "themed"',
                '  ✓ Using theme "example" (@nera-static/theme-example)',
                expect.stringMatching(/^ {2}• pages\/imprint\.md and pages\/privacy\.md/),
                '  ✓ Set the site\'s name "Brot & Zeit" and language "de" in config/app.yaml',
                expect.stringMatching(/^ {2}✓ Copied the "en" translations to "de"/),
                expect.stringMatching(/^ {2}✓ Added the Nera skill/),
                '📦 Installing dependencies...',
                '✅ Done!',
                '👉 Next steps:\n  cd themed\n  npm run dev\n',
            ]),
        )
    })

    it('in place with a downloaded starter: kept files, download and starter lines in log', async () => {
        const dir = path.join(workdir, 'here')
        await fs.mkdir(dir)
        await fs.writeFile(path.join(dir, 'AGENTS.md'), '# mine\n')
        const lines = []
        // The real fetchStarter → packStarter chain, with npm pack and tar
        // replaced by a copy of the fixture.
        const exec = (cmd, args, options) => {
            if (cmd === 'npm') {
                const dest = args[args.indexOf('--pack-destination') + 1]
                fssync.writeFileSync(path.join(dest, 'starter-1.0.0.tgz'), '')
            } else {
                const out = path.resolve(options.cwd, args[args.indexOf('-C') + 1])
                fssync.cpSync(FIXTURE, path.join(out, 'package'), { recursive: true })
            }
        }
        const result = await createSite('.', {
            cwd: dir,
            install: false,
            starter: 'blank',
            log: (line) => lines.push(line),
            fetchStarter: (spec, options) =>
                fetchStarter(spec, {
                    ...options,
                    pack: (npmSpec, o) => packStarter(npmSpec, { ...o, exec }),
                }),
        })

        expect(stdoutWrite).not.toHaveBeenCalled()
        expect(consoleLog).not.toHaveBeenCalled()
        expect(result.dir).toBe(dir)
        expect(result.firstSteps).toMatch(/^## First steps\n\nEdit `pages\/about\.md`/)
        expect(lines).toEqual(
            expect.arrayContaining([
                '📦 Downloading the starter "blank"...',
                '  • Kept your existing AGENTS.md',
                '  ✓ Applied the "Minimal" starter (nera-starter-minimal)',
                `\n${result.firstSteps}\n`,
                '👉 Next steps:\n  npm install\n  npm run dev\n',
            ]),
        )
    })

    it('scaffoldProject still returns the path and defaults to console.log and inherit', async () => {
        consoleLog.mockImplementation(() => {})
        const execNpm = vi.fn((args) => (args[0] === '--version' ? '10.9.0\n' : ''))
        const target = await scaffoldProject('cli', { cwd: workdir, execNpm })
        expect(target).toBe(path.join(workdir, 'cli'))
        expect(consoleLog).toHaveBeenCalledWith('✅ Done!')
        expect(execNpm).toHaveBeenLastCalledWith(['install'], {
            cwd: target,
            stdio: 'inherit',
            env: process.env,
            signal: undefined,
        })
    })
})
