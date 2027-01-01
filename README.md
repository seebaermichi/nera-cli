# @nera-static/nera

[![Test](https://github.com/seebaermichi/nera-cli/actions/workflows/test.yml/badge.svg)](https://github.com/seebaermichi/nera-cli/actions/workflows/test.yml)
[![npm version](https://img.shields.io/npm/v/@nera-static/nera)](https://www.npmjs.com/package/@nera-static/nera)

The Nera CLI — scaffold, build, preview and update a [Nera](https://github.com/seebaermichi/nera)
static site with a single command. It runs over the [`@nera-static/core`](https://github.com/seebaermichi/nera)
engine and is the one package a Nera site depends on.

📖 **Documentation:** [nera.js.org](https://nera.js.org)

## Quick start

```bash
npx @nera-static/nera new my-site
cd my-site
npm run dev            # or: nera dev
```

Already in the folder the site should live in? `nera new .` scaffolds into the
current folder instead. The folder must be empty apart from dotfiles such as
`.git` and an `AGENTS.md`/`CLAUDE.md` an AI assistant may have written first
(an existing `.gitignore`, `AGENTS.md` or `CLAUDE.md` is kept), and the
package is named after the folder (`My Bakery` → `my-bakery`).

## Commands

| Command | What it does |
|---|---|
| `nera new <name>` | Scaffold a new thin Nera site (one dependency: `@nera-static/nera`). Add `--starter <spec>` to start from a starter kit or `--theme <name>` to start from a theme (not both), `--variant <id>` to pick the look of a starter with variants (only with `--starter`; without it such a starter gives its default look), `--name "<site name>"` and `--lang <code>` to set `name:` and `lang:` in `config/app.yaml` (a new language gets a copy of the current language's `translations:` entry to translate), `--no-install` to skip `npm install`. On a terminal, without `--starter` or `--yes`, it asks what you are building, the site name and the language (`--starter blog` asks only which blog); without `--yes` it also asks "Which look?" when the starter has variants and no `--variant` is given. Without a terminal it never asks. `nera new .` scaffolds into the current, empty folder (dotfiles, `AGENTS.md` and `CLAUDE.md` allowed). Every new site also gets the `nera` skill for AI assistants. |
| `nera add <plugin>` | Add an official plugin to the site: `npm install @nera-static/plugin-<name>`, copy the plugin's default `config/<name>.yaml` when the site has none (an existing file is kept as it is), and run the plugin's `publish-template.js` binary when it ships one, which copies its templates into `theme/views/vendor/plugin-<name>/` (skipped when that folder exists; `npx nera-<name> --force` overwrites it). The plugin is `<name>` or `@nera-static/plugin-<name>` (e.g. `nera add sitemap`); another scope, a version, a path or `plugin-utils` is refused before npm runs, and so is a folder that is no thin Nera site. Templates still have to be included by hand. `--json` prints one JSON object (see [Machine-readable output](#machine-readable-output)). |
| `nera build` | Render `pages/` → `public/`. With `--check`, then run `nera check` on the result — one command for CI. `--json` prints the result as one JSON object (see [Machine-readable output](#machine-readable-output)). |
| `nera dev` | Build, serve `public/`, and rebuild on change; an open browser tab reloads after each successful rebuild. Watches `pages/`, `config/`, `theme/`, a local theme (`theme: ./themes/<name>`) and the data folder of `@nera-static/plugin-page-data` (`data/`, or `folders.data` in `config/app.yaml`). |
| `nera serve` | Serve the already-built `public/` folder. |
| `nera update` | Update the site's Nera packages and raise their caret ranges in `package.json` (and `package-lock.json`) to the installed versions, then create a missing `AGENTS.md`/`CLAUDE.md` and refresh the Nera part of `AGENTS.md` and the `nera` skill (see [Instructions for AI assistants](#instructions-for-ai-assistants)). On a legacy cloned site, `nera update --migrate` converts it to the thin model. |
| `nera validate` | Check the site's sources (layouts, includes, YAML) before publishing; exits non-zero on any error. `--json` for machine-readable output. |
| `nera check` | Check the built `public/` for broken links, accessibility, privacy and legal-notice problems (see below). Build first. `--external` also requests the links to other sites. `--json` for machine-readable output. |
| `nera publish` | Publish the site through GitHub: sign in with the "Nera Static" GitHub App, create (or reuse) the repository, generate `.github/workflows/deploy.yml` (its build job keeps `.nera-cache` between runs, so `@nera-static/plugin-images` re-encodes only new or changed images, and fetches the whole git history without old file contents, so `lastmod_from_git` of `@nera-static/plugin-sitemap` works), push, and follow the Actions run. The host is GitHub Pages (`--target github-pages`, the default): it switches Pages on with the GitHub Actions build type, sets `base_path` in `config/app.yaml` to match the Pages address (`/<repo>` for a project page, none for a `<user>.github.io` repository or a custom domain) and prints the live URL. `--domain <host>` sets a custom domain in the Pages settings (no `CNAME` file), checks its DNS on every run and prints the records to set when they are missing or wrong; they never stop the publish. Or the host is Netlify (`--target netlify`): GitHub Actions still builds the site, and the deploy job uploads `public/` to Netlify's API, so Netlify's own build never runs. `nera publish` signs in to Netlify through the "Nera CLI" OAuth app (it prints the authorize link and opens it in a terminal, links the sign-up page if you have no account, and waits), creates the Netlify site named after the repository and lets everyone see it, also where your Netlify team starts new sites as private (or reuses the one in `config/publish.yaml`, which stays as private or public as it is), stores `NETLIFY_AUTH_TOKEN` and `NETLIFY_SITE_ID` as encrypted repository secrets, removes `base_path` and prints the live URL (`https://<site>.netlify.app`, or the custom domain). `--domain <host>` sets the Netlify custom domain and checks its DNS (`A 75.2.60.5` for a bare domain, a `CNAME` to `<site>.netlify.app` otherwise); Netlify issues the certificate by itself. Netlify's free plan has 300 credits a month and each production deploy costs 15, so about 20 deploys use it up (bandwidth comes on top) and Netlify then pauses your sites until the next month: the first set-up says so, and later runs warn before the push once this month's deploys reach 80 % of the budget. The chosen target is kept in `config/publish.yaml`, so a later `nera publish` reuses it. Without `--target` and without a target in `config/publish.yaml`, `nera publish` on a terminal asks "Is this a site for a business?" (Enter: no) and then where to publish: Netlify is recommended for a business (its terms allow commercial sites on the free plan, GitHub Pages' do not), GitHub Pages otherwise, and Enter takes the recommended one; Ctrl-C cancels before anything is signed in to or written. With `--yes`, `--json` or without a terminal nothing is asked and the target is GitHub Pages. `nera publish --target <other>` on a site already published to the other host moves it: the new host is set up and the workflow's deploy job swapped, the old host is left untouched, and the CLI prints how to remove the site there (GitHub Pages: "Unpublish site" in the repository's Pages settings; Netlify: delete the site in app.netlify.com and the two now unused repository secrets) and that a custom domain points to the old host until its DNS records change (`--domain <host>` sets it on the new one). `--json` then reports the old target's id as `movedFrom`. `--repo <name>` names the repository (default: the folder name), `--private` makes it private (GitHub Pages serves a private repository only on a paid plan), `--yes` never asks, `--json` prints one JSON object (`url` holds the live URL) and the browser steps as JSON lines on stderr (see [Machine-readable output](#machine-readable-output)), `--sign-out` removes the stored GitHub and Netlify tokens. The Netlify token is kept like the GitHub one (keychain, else `~/.config/nera/netlify-credentials.json`); `NERA_NETLIFY_TOKEN` takes precedence and is never written. |

A scaffolded site is a thin project — no vendored engine, no clone. It lists one
dependency, a caret range starting at the version of the CLI that created it,
and its scripts call the CLI:

```jsonc
{
  "scripts": {
    "dev": "nera dev", "build": "nera build", "serve": "nera serve",
    "validate": "nera validate", "check": "nera build --check"
  },
  "dependencies": { "@nera-static/nera": "^1.16.0" },
  "overrides": {
    "js-beautify": { "glob": "^15.0.14", "editorconfig": { "minimatch": "^11.0.1" } }
  }
}
```

The `overrides` block is temporary: it is the scoped override from
`@nera-static/core`'s README that keeps `npm audit` clean of GHSA-3g3m-2fjr-6pw4
(`glob`) and GHSA-g3hv-75wg-m249 (`minimatch`), which reach a site through
`js-beautify` 2.0.3 and which `npm audit fix` cannot resolve. It replaces only
the copies under `js-beautify` and changes no page. Remove it once a core
release names a fixed `js-beautify` in its changelog; `nera update` neither
adds nor removes it.

## Instructions for AI assistants

Every scaffolded site carries an `AGENTS.md`, the file Codex, Cursor, Copilot
and other assistants read first, and a `CLAUDE.md` holding the single line
`@AGENTS.md`, so Claude Code loads the same text. `AGENTS.md` covers what
Nera is, the folder map, the commands, the common traps, and the check loop:
`nera validate`, then `nera build --check`, after every change.

It ends with a **Notes for this site** section for your own instructions —
brand voice, pages not to touch, where the site is deployed. It starts below
the marker line `<!-- nera:site-notes … -->`; keep that line in place. The
part above it is Nera's and may be replaced by a later Nera version; your
notes below it are yours.

`nera update` keeps both files current, with no extra flag. After the
packages are updated (and after `nera update --migrate`) it:

- creates `AGENTS.md` and `CLAUDE.md` when they are missing, so a site made
  before 1.6.0 gets them too;
- replaces only the part of `AGENTS.md` above the first line starting with
  `<!-- nera:site-notes`, taking the new text from the installed
  `@nera-static/nera`'s template; the marker line and everything below it
  stay byte for byte as they are;
- leaves an `AGENTS.md` without that line alone and prints a hint: copy the
  marker line from the template directly above your own notes to opt in;
- never touches an existing `CLAUDE.md`.

A file is written only when its content changes, so running `nera update`
again changes nothing.

### The `nera` skill

Every site also gets the `nera` [Agent Skill](https://agentskills.io): a
`SKILL.md` with the workflow (scaffold, content, plugins, `nera validate`,
`nera build --check`, deploy `public/`) and short recipes — business site,
blog, portfolio, contact form, search, images, multilingual site, custom
domain — that assistants load when a task matches. It lives in two folders,
`.agents/skills/nera/` (Codex, Cursor, Copilot, Gemini CLI) and
`.claude/skills/nera/` (Claude Code); commit them with the site.

Both folders are Nera's: `nera new` writes them, and `nera update` (also after
`--migrate`) replaces them with the skill of the installed `@nera-static/nera`,
removing files the new version no longer has. Put your own instructions in
`AGENTS.md`'s notes section or in a skill folder of your own; other folders
under `.agents/skills/` and `.claude/skills/` are never touched. The source is
[`skills/nera/`](skills/nera/) in this repository.

## Starting from a theme

```bash
npx @nera-static/nera new my-site --theme example
```

This installs the theme (`example` → `@nera-static/theme-example`; a full
package name such as `@acme/my-theme`, or a local path such as `./my-theme`,
works too), sets `theme:` in `config/app.yaml`, and leaves out the scaffold's
starter templates.

That last part matters. A site's own `theme/views/` wins over its theme's views
**file by file** — that is how you override a single theme template. Without
`--theme`, `nera new` writes a starter `theme/views/layouts/layout.pug` and
`theme/views/pages/default.pug`, the same names a theme uses, so a theme added
later stays hidden behind them. Each starter file carries a
`//- nera:scaffold-default` first line, and `nera validate` warns
(`theme-shadowed`) while such a file hides a theme's. Delete it to use the
theme's version, or delete the marker line to keep yours.

## Starter kits

```bash
npx @nera-static/nera new my-site --starter blank --name "Brot & Zeit" --lang de
```

A starter kit is a whole ready-to-edit site: sample pages, config, optional
site-level `theme/` overrides, assets and the theme and plugins it depends on.
`nera new` copies its `pages/`, `config/`, `theme/`, `assets/`, `plugins/` and
`.neraignore` over the base template, adds its `dependencies` to the site's
`package.json`, applies `--name` / `--lang`, installs, and prints the
`## First steps` section of the starter's README (nothing, when it has none).
After that the site owns the files; a starter has no update path (the theme it
depends on still updates through npm).

`--starter` takes:

- a starter name: `blank` → `@nera-static/starter-blank`, `blog` →
  `@nera-static/starter-blog`, `stack` → `@nera-static/starter-stack`,
  `ansitz` → `@nera-static/starter-ansitz`, `umwege` →
  `@nera-static/starter-umwege`, `business` → `@nera-static/starter-business`,
  `portfolio` → `@nera-static/starter-portfolio`;
- a package name: `@acme/starter-shop`, or unscoped `nera-starter-shop`;
- a GitHub URL: `https://github.com/owner/repo` (optionally `.git`, `#ref`),
  or `github:owner/repo#ref`;
- a local path: `./my-starter`, `../my-starter` or an absolute path.

Packages and GitHub repositories are downloaded with
`npm pack --ignore-scripts`, so no script of the starter runs. A starter is a
package whose `package.json` has a `nera.starter` field
(`{ "label": "…", "description": "…" }`); anything else is refused. One that
sets `theme:` in its `config/app.yaml` leaves out the scaffold's starter
templates, as `--theme` does.

Run `nera new my-site` on a terminal and it asks instead:

```text
What are you building?
  1) Empty — the base template, no starter
  2) …
Choose 1–2 [1]:
Site name [My Nera Site]:
Language [en]:
```

The list comes from the npm registry (packages with the keyword
`nera-starter`, official `@nera-static/` ones first), or from a short list
bundled with the CLI when the registry cannot be reached. Enter accepts the
default. Every question has a flag (`--starter`, `--name`, `--lang`); with
`--yes`, or without a terminal (scripts, CI, AI agents), nothing is asked and
`nera new` scaffolds the base template.

`--starter blog` on a terminal asks one question, which blog:

```text
Which blog?
  1) Blog (blog)
  2) Blog for developers (stack)
  3) Photo blog (ansitz)
  4) Travel blog (umwege)
Choose 1–4 [1]:
```

Enter, or the end of input, takes the plain blog; a number or a name picks
another. With `--yes`, or without a terminal, `--starter blog` is the plain
`@nera-static/starter-blog`, as before, so a script or agent that runs
`--starter blog --yes` gets the same site. `--starter stack`, `ansitz` or
`umwege` picks the blog directly and asks nothing.

### Starters with variants

One starter package may carry several looks, its **variants**. Pick one with
`--variant <id>`:

```bash
npx @nera-static/nera new my-site --starter ./my-starter --variant b --yes
```

Without `--variant`, on a terminal and without `--yes`, `nera new` asks after
the starter is downloaded (and after the site name and language, when it asked
those):

```text
Which look?
  1) Alpha — The first look (a)
  2) Beta — The second look (b)
Choose 1–2 [1]:
```

The starter's default look is listed first; Enter, or the end of input, takes
it, a number or an id picks another, and Ctrl-C cancels with nothing created.
With `--yes`, or without a terminal, nothing is asked and the default look is
used. `--variant` without `--starter` fails before anything is asked; an id
the starter does not declare fails naming the ones it does, and `--variant`
for a starter without variants fails too, both before anything is written.

A starter author declares the variants in `nera.starter`, with the files every
look shares at the package root and each look's own files in
`variants/<id>/` (add `variants` to `files`):

```json
{
    "nera": {
        "starter": {
            "label": "Variants",
            "description": "Two looks",
            "default": "a",
            "variants": [
                { "id": "a", "label": "Alpha", "description": "The first look", "dependencies": ["@acme/theme-alpha"] },
                { "id": "b", "label": "Beta", "description": "The second look", "dependencies": ["@acme/theme-beta"] }
            ]
        }
    },
    "dependencies": { "@acme/theme-alpha": "^1.0.0", "@acme/theme-beta": "^2.0.0" }
}
```

An id is lowercase letters, digits and dashes; `default` names the variant
taken without a choice. `nera new` copies the shared entries first, then the
chosen variant's `variants/<id>/` entries over them, file by file (a variant's
`config/app.yaml` replaces the shared one whole). A variant's `dependencies`
name packages from the top-level `dependencies`, which keep the ranges: the
site gets the shared ones (named by no variant) plus the chosen variant's, so
another look's theme stays out. The First steps come from
`variants/<id>/README.md` when it has the section, else from the root README.

The official starters: `blank` (`@nera-static/starter-blank`, one accessible
layout, no theme), `blog` (`@nera-static/starter-blog`, a plain blog on
`@nera-static/theme-blog` 2.x with a series, tags, an archive by year, an Atom
feed and a sitemap), `stack` (`@nera-static/starter-stack`, a blog for
developers on `@nera-static/theme-stack` with highlighted code, series and
search), `ansitz` (`@nera-static/starter-ansitz`, a photo blog on
`@nera-static/theme-ansitz` with large photographs, a series and search),
`umwege` (`@nera-static/starter-umwege`, a travel blog on
`@nera-static/theme-umwege` with trip facts, places, photographs and search),
`business` (`@nera-static/starter-business`, a small-business site on
`@nera-static/theme-business` with services, opening hours and a contact
form) and `portfolio` (`@nera-static/starter-portfolio`, a designer's
portfolio on `@nera-static/theme-business` with projects in image galleries,
an about page and a contact form).

## Checking the built site

```bash
nera build --check    # build, then check — what a CI job runs
nera check            # check an existing public/ without rebuilding
nera check --external # also request the links to other sites
```

`nera validate` reads the sources; `nera check` reads the **built** output — the
page a visitor gets, with its layout, navigation, footer, scripts, stylesheets
and fonts — and reports what a parser can find there:

- **Links** (`link-*`): links to pages or files the build does not hold, jump
  targets (`#contact`) the target page does not have, missing images, links into
  another language without `hreflang`.
- **Accessibility** (`a11y-*`, WCAG 2.2 AA where machine-decidable): `<html
  lang>`, `<title>`, one `<h1>`, heading jumps, `alt` text, form labels, link
  names, `<main>`, a skip link, named navigations, duplicate ids, zoom blocked
  by the viewport.
- **Privacy** (`privacy-*`, DSGVO / TDDDG): resources loaded from another host
  (Google Fonts, YouTube, analytics, …), `http://` resources, and — opt-in —
  scripts using cookies or browser storage.
- **Legal notice** (`legal-*`, DDG / MStV): every page links to the imprint and
  the privacy policy, and those pages do not cite a superseded law (TMG, TTDSG,
  § 55 RStV).

Every finding is a **warning** by default, so `nera check` exits `0`; it exits
`1` only when a rule you promoted to `error` fires. Without `public/` it stops
with "run `nera build` first". A template problem is reported once, with the
number of pages it appears on.

`--external` adds a second report about the links to other sites, and is the only
part that uses the network. Each address is requested once. A link is *broken*
when the server answers 404 or 410 or the host does not exist, and *not
confirmed* after any other error or without an answer in time: many sites refuse
automated requests to pages that work, so open those in a browser. The report
never changes the exit code. `nera build --check` requests nothing.

These are hints, not legal advice, and a clean run is not proof of compliance:
automated checks find only part of the accessibility problems (about a third of
WCAG failures), and contrast, focus visibility or whether a law applies to your
site are not checked. Every report ends with that reminder.

Configure it in `config/validate.yaml` (optional):

```yaml
rules:
  a11y-img-alt: error         # promote: fails the check
  a11y-target-blank: warning  # enable an opt-in rule
  a11y-skip-link: off         # disable
legal:
  imprint: { de: /de/impressum.html, en: /en/imprint.html }
  privacy: { de: /de/datenschutz.html, en: /en/privacy.html }
privacy:
  allowed_hosts: [cdn.example.org]   # third-party hosts you have accounted for
```

Silence a rule on one page with `validate_ignore: [a11y-h1]` in its frontmatter.
To silence a rule on whole files or folders, list them under `ignore` — this
works for `nera validate` too, e.g. for `layout-missing` on content fragments
another page pulls in, or on drafts, which have no `layout` on purpose:

```yaml
ignore:
  layout-missing:
    - pages/*/references     # a folder covers everything below it; * = one folder name
    - pages/de/blog/drafts
```

Your own host is `origin` in `config/app.yaml`, else `app_origin` in
`config/canonical-links.yaml`. Without `legal.*` config, the imprint and privacy
links are found by their text in German and English only (*Impressum*,
*Imprint*, *Datenschutz*, *Privacy*, …); pages in other languages need
`legal.imprint.<lang>` / `legal.privacy.<lang>`. The full rule tables, with the
WCAG criterion or law behind each rule, are in the
[`@nera-static/validate` README](https://github.com/seebaermichi/nera-validate#checking-the-built-output).

## Machine-readable output

`nera validate --json`, `nera check --json` and `nera build --check --json`
print exactly one JSON object on stdout and nothing else, for an AI agent or a
script to parse:

```json
{
  "ok": true,
  "results": [
    {
      "file": "public/index.html",
      "line": 26,
      "severity": "warning",
      "rule": "a11y-skip-link",
      "message": "the first focusable element is not a skip link — …"
    }
  ]
}
```

`results` is the validator's list as it is, in the same order (`severity` is
`error` or `warning`); `ok` is `true` exactly when the exit code is `0`, so
warnings alone keep it `true`. When the command cannot run — no `public/` for
`nera check`, a failed build, a config the validator cannot read — stdout holds
`{ "ok": false, "error": "<message>", "results": [] }` and the exit code is `1`.
Every log line (the build log, plugin output) goes to stderr, and the exit code
is the same as without `--json`. `nera build --json` without `--check` prints
`{ "ok": true, "results": [] }` after a successful build.

`nera check --external --json` adds `external`, the findings about links to other
sites. Each has the fields above plus the requested `url` and a `status`
(`broken` or `not-confirmed`). When the external check itself failed, `external`
is `[]` and `externalError` holds the message. Neither changes `ok` or the exit
code.

`nera add <plugin> --json` prints what it did:

```json
{
  "ok": true,
  "plugin": "@nera-static/plugin-sitemap",
  "config": { "file": "config/sitemap.yaml", "status": "copied" },
  "templates": "none"
}
```

`status` is `copied`, `kept` (the site already had the file) or `none` (the
plugin ships no default), `templates` is `published` when the plugin's
template binary ran and `none` when it has none. npm's and the binary's
output go to stderr. On failure stdout holds `{ "ok": false, "error": "<message>" }`
and the exit code is `1`.

`nera publish --json` prints one object on stdout once the run is over:
`{ "ok": true, "url", "repository", "sha", "run" }` (plus `movedFrom` on a move
to another host), or `{ "ok": false, "error" }` with the `repository` and `sha`
the run had reached and, when the Actions run failed, `deploy: { run, job,
step, excerpt, hint }`. While it waits for you in the browser, it also writes
an event as one JSON line on stderr, between the log lines (NDJSON: a line
that parses as a JSON object with an `event` field is an event, every other
line is a log line):

```text
{"event":"action_required","action":{"kind":"github_sign_in","code":"ABCD-1234","url":"https://github.com/login/device"}}
{"event":"action_done","kind":"github_sign_in"}
{"event":"action_required","action":{"kind":"github_app_install","url":"https://github.com/apps/nera-static/installations/new"}}
{"event":"action_done","kind":"github_app_install"}
{"event":"action_required","action":{"kind":"netlify_sign_in","url":"https://app.netlify.com/authorize?response_type=ticket&ticket=…"}}
{"event":"action_done","kind":"netlify_sign_in"}
```

`action_required` comes right after the log line that asks for the step, and
`action_done` once it is done; a step that is not needed (a stored token, an
app already installed, `NERA_GITHUB_TOKEN`) writes neither, and a step that fails
writes no `action_done`. `github_sign_in` carries the code to enter (`code`)
and the page to enter it on (`url`), `github_app_install` and
`netlify_sign_in` the page to open (`url`). No event carries a token or
GitHub's device code. Without `--json` no event is written.

## Programmatic API

A program can use the catalogs, site creation (as a folder or as a set of
files), adding a plugin, both validator passes and the pieces of
`nera publish` a tool without a site folder needs (the repository, the deploy
workflow, GitHub Pages) without spawning `nera`:

```js
import { listCatalog, createSite, validate, check, hasErrors } from '@nera-static/nera'

const themes = await listCatalog('themes')
const { dir, firstSteps } = await createSite('my-site', {
    cwd: '/path/to/projects',
    starter: 'blog',
})
const results = validate({ cwd: dir })
if (hasErrors(results)) console.error(results)
```

-   `listCatalog(kind, { fetch, timeout })` — `kind` is `starters`, `themes` or
    `plugins`. Returns `[{ name, package, version, description, official, npm }]`
    from the npm registry: the official `@nera-static/*` packages first, then
    third-party ones; `name` is what `--starter`/`--theme` take. Starters fall
    back to `BUNDLED_STARTERS` (the official starters, exported too) when the
    registry cannot be reached; themes and plugins throw a `CatalogError`.
    An official starter with looks (`--variant`) also carries
    `variants: [{ id, label }]`, on both paths; every other entry has no
    `variants` key.
    `listStarters()` is the starter list `nera new`'s picker shows, with
    `variants` where the catalog has them.
-   `createSite(projectName, { cwd, starter, variant, chooseVariant, theme, name, lang, install, log, env, signal })`
    — what `nera new` does, without a prompt. `projectName` is the new folder
    under `cwd`, or `.` for `cwd` itself. `variant` picks a look of a starter
    with variants by id (it needs `starter`; without it such a starter gives
    its default). `chooseVariant({ label, variants, default })` is for
    interactive callers and never needed: called only when the starter has
    variants and no `variant` is given, it returns the chosen id, and an
    error it throws aborts before anything is written. Returns `{ dir, firstSteps }`, the
    latter the starter's `## First steps` section or `null`. Every progress line
    goes to `log` (default: stderr) and `npm install`'s output to stderr, so
    nothing is written to stdout and nothing is read from stdin — safe for an
    MCP server over stdio. The starter download (`npm pack`, `tar`) and
    `npm install` (`install`, default `true`) run asynchronously, so the
    caller's event loop keeps running; with a `theme` from npm the install
    names the theme package, so `package.json` gets a caret range for it, as
    with `nera new`. `env` (default `process.env`) is the environment of every
    child — `npm --version`, `npm pack`, `tar` and `npm install` — e.g. a `PATH`
    with a bundled npm first. `signal` (an `AbortSignal`) kills the running
    child and rejects with `signal.reason`: a new folder is removed, while for
    `.` nothing is removed and the error names what was already written. A
    failed install without an abort keeps the folder, where `npm install` can
    be rerun. `validateProjectName(projectName)` is the check `createSite` runs
    on `projectName` first, on its own: it returns a valid name unchanged
    (letters, digits, dots, dashes and underscores, starting with a letter or
    digit) and throws the error `createSite` would reject with otherwise; `.`
    is not a project name and throws.
-   `addPlugin(spec, { cwd, log, env, signal })` — what `nera add` does, for
    the site in `cwd`. `spec` is `<name>`, `plugin-<name>` or
    `@nera-static/plugin-<name>`; anything else, or a folder that is no thin
    Nera site, throws before npm runs. Returns
    `{ plugin, config: { file, status }, templates }`, the `--json` object
    without `ok`. Progress lines go to `log` (default: stderr), npm's and the
    template binary's output to stderr, and nothing is read from stdin. `env`
    and `signal` work as for `createSite`: the environment of both children,
    and an `AbortSignal` that kills the running child and rejects with
    `signal.reason`.
-   `pluginFiles(spec, { paths, read, lockfileTimeout, isolateNpm, log, env, signal })`
    — the file changes
    `addPlugin` would make, for a caller that has no site folder. The site is
    `paths` (every file path, relative to its root and `/`-separated, as
    GitHub's tree API lists them) and `read(path)` (a file's text, asked only
    for `package.json`, `package-lock.json` and `config/app.yaml`). Resolves
    `{ plugin, version, config: { file, status }, templates, files }`:
    `config.status` is `copied`, `kept` or `none` as for `addPlugin`,
    `templates` is `published`, `kept` (the site's
    `<views>/vendor/plugin-<name>/` exists) or `none`, and `files` holds the
    new or changed files as `[{ path, content }]` (`content` a `Buffer`):
    `package.json` and `package-lock.json` with the plugin added, the default
    config when copied, and every `.pug` under the package's `views/` when it
    ships a `publish-template.js` bin. A spec that is no official plugin, a
    folder that is no thin Nera site, and a site whose `package.json` or
    lockfile takes a package from anywhere but `https://registry.npmjs.org/`
    (git, URLs, `file:`, `link:`, workspaces) are refused before npm runs.
    npm resolves the plugin into a copy of the two files
    (`npm install <pkg> --package-lock-only --ignore-scripts --no-audit --no-fund`,
    without the site's `.npmrc`) and downloads that version
    (`npm pack --ignore-scripts`) in a folder under the OS temp folder that
    is removed before the promise settles; nothing is installed, no package
    code runs, and nothing goes to stdout. `lockfileTimeout` and `isolateNpm`,
    both off by default, are for a server; see
    [`pluginFiles` on a server](#pluginfiles-on-a-server).
-   `validate({ cwd })` and `check({ cwd })` — `nera validate` and `nera check`
    for the site in `cwd`, returning the validator's records (the `results` of
    the JSON above). `check` throws when there is no build yet. `hasErrors(results)`
    is `true` when any record is an error.
-   `checkExternal({ cwd })` — the second report of `nera check --external`, a
    `Promise` of the `external` list above. It rejects when there is no build
    yet. It requests whatever address a page names, your internal network
    included, so a server that checks sites of others uses `checkExternalLinks`
    of `@nera-static/validate` with its own `fetch` instead.
-   `renderDeployWorkflow({ target })` — the deploy workflow `nera publish`
    writes as `.github/workflows/deploy.yml`, as text (a `Promise<string>`),
    its generated first line included: commit it unchanged and a later
    `nera publish` to the same target leaves the file as it is. `target` is a
    `--target` id, `github-pages` (default) or `netlify`; any other id rejects,
    naming the available ones. `basePathOf(htmlUrl)` is the `base_path` a site
    served at that URL needs, as `nera publish` sets it for GitHub Pages:
    `/site` for `https://octo.github.io/site/`, `''` for a site at the root.
    `DEPLOY_WORKFLOW_PATH` is that file's path relative to the site's root,
    with `/` on every OS: the `path` the GitHub Actions API reports for its runs.
-   `siteFiles(projectName, { starter, variant, name, lang, lockfile, lockfileTimeout, isolateNpm, copyStarter, log, env, signal })`
    — a new site as a set of files, for a caller that has no site folder.
    Resolves `{ files: [{ path, content }], firstSteps }`: what
    `createSite(projectName, { install: false })` writes, `path` relative to
    the site's root with `/` on every OS and `content` a `Buffer` (starters
    ship images; encode it as the destination needs, e.g.
    `content.toString('base64')`), in a stable order. `projectName` is the
    site's package name (`.` is refused). `starter`, `variant`, `name` and
    `lang` work as for `createSite`; `theme` is refused, because a theme's
    `latest` placeholder is only replaced by a real install. `lockfile`
    (default `true`) adds the `package-lock.json` that `npm ci` in the deploy
    workflow needs: npm resolves the dependencies from the registry
    (`npm install --package-lock-only --ignore-scripts --no-audit --no-fund`),
    installs nothing and runs no package script. The site is built in a folder
    of its own under the OS temp folder, removed before the promise settles,
    also after an error or an abort; nothing else is written to disk and
    nothing to stdout. A local starter path is read from this machine, so a
    hosted caller checks a `starter` it got from a user first. `signal` kills
    the running child and rejects with `signal.reason`. Three options, all off
    by default, are for a server; see
    [`siteFiles` on a server](#sitefiles-on-a-server).
-   `createRepository({ token, fetch, name, private, log })` — creates the
    site's GitHub repository the way `nera publish` does (`POST /user/repos`
    with `auto_init`, public unless `private`) and writes no file. `token` is
    a user access token of the [Nera Static](https://github.com/apps/nera-static)
    GitHub App, which must be installed on the account; `fetch` (default: the
    global one) is what every request goes through, and a `client` (an object
    whose `post(path, body)` resolves GitHub's JSON and rejects with an error
    carrying GitHub's `status`) can stand in for both. Resolves
    `{ repository, owner, name, private, defaultBranch, htmlUrl, created, publishConfig }`;
    `publishConfig: { path, content }` is the site's `config/publish.yaml`,
    for the caller to commit. Its errors carry a `code`: `invalid_name`
    (before any request), `name_taken` and `not_permitted` (GitHub answered
    403: the app is not installed on the account, or may not create
    repositories there). `isValidRepoName(name)` is the name check on its
    own, a boolean that never throws, and `GITHUB_APP_INSTALL_PAGE` the page
    where the app is installed, which the `not_permitted` message names.
-   `enablePages({ token, fetch, repository, log })` — switches GitHub Pages
    on for the repository with the `workflow` build type, the way
    `nera publish` does: new, left as it is when it is already on, or switched
    over from a branch deploy. `repository` is what `createRepository`
    resolves (`owner`, `name`, `private`); `token`, `fetch` and `client` as
    there (the client with `get` and `put` too). Resolves
    `{ htmlUrl, basePath, buildType }`: the address GitHub serves the site at,
    the `base_path` a site there needs (`/site`, or `''` at the root) and
    `'workflow'`. A private repository on a plan without Pages for private
    repositories rejects with the `code` `pages_private_plan`. Writes no file
    and sets no custom domain.
    `appConfigWithBasePath(appYamlText, basePath)` returns the text of
    `config/app.yaml` with that `base_path` set, or removed for `''`, comments
    and the other keys kept; a text that already says so comes back unchanged.
    It reads and writes no file.

The last three are `nera new` and `nera publish` for a tool that works through
the GitHub API alone, with no site folder, no `npm install` and no `git`:

```js
import {
    siteFiles, createRepository, renderDeployWorkflow, enablePages,
    appConfigWithBasePath, DEPLOY_WORKFLOW_PATH,
} from '@nera-static/nera'

const { files } = await siteFiles('my-site', { starter: 'blog' })
const repository = await createRepository({ token, name: 'my-site' })
const workflow = await renderDeployWorkflow()
const { htmlUrl, basePath } = await enablePages({ token, repository })

const withAddress = (file) => (file.path === 'config/app.yaml'
    ? { ...file, content: appConfigWithBasePath(file.content.toString(), basePath) }
    : file)

const commit = [
    ...files.map(withAddress),
    repository.publishConfig,
    { path: DEPLOY_WORKFLOW_PATH, content: workflow },
]
```

The order matters: the files first (nothing exists on GitHub while a starter
or the registry can still fail), then the repository, the workflow's text,
Pages, and last the one commit of everything onto `repository.defaultBranch`,
whose push starts the workflow with Pages already on and `base_path` already
right. The commit itself is the caller's, through GitHub's Git Data API. None
of the three writes to stdout, reads stdin or logs the token: progress lines go
to `log` (default: stderr).

Building, `nera dev`, `nera serve` and `nera publish` itself are not part of
the API: run the `nera` bin for those. Only `@nera-static/nera` and
`@nera-static/nera/package.json` can be imported; the bin and the `skills/`
folder are reached by path from `package.json`'s folder.

### `siteFiles` on a server

A server that builds sites for others can turn on three options. Each works on
its own:

```js
const { files } = await siteFiles('my-site', {
    starter: 'blog',
    lockfileTimeout: 60_000,
    isolateNpm: true,
    copyStarter: true,
    signal,
})
```

-   **`lockfileTimeout`** (milliseconds, a whole number from 1 to 2147483647)
    limits how long npm may take to resolve the lockfile, and gives that step's
    errors a `code`:
    -   `registry_timeout`: the time was up, and npm was killed.
    -   `registry_failed`: npm ended with an error, or something else killed
        it. The message carries npm's own reason (its first three error lines,
        at most 300 characters, without the path of its debug log), `cause` the
        child's error with its `code`, `stdout` and `stderr`.

    It also runs every child in a process group of its own. The timeout and
    `signal` then end everything the child started, not only the child, and so
    does the child's own exit. What it does not cover:
    -   The npm version check and a starter download are outside the timeout;
        `signal` is what bounds them. A failed download has neither of these codes.
    -   An npm that cannot be started keeps its own error (`ENOENT`; on Windows a
        shell starts npm, so there it is a `registry_failed`), and an npm that
        ends well but writes no lockfile gets an error without a `code`.
    -   A process that leaves the group keeps running. On Windows, which has no
        such groups, the timeout and `signal` end npm's process tree, but what
        outlives an npm that has already exited is not found.
    -   Ctrl-C in a terminal does not reach the children; abort `signal` instead.
-   **`isolateNpm`** hides the caller from npm. Every npm call (the version
    check, `npm pack` for a starter, the lockfile) gets an environment built from
    scratch: `PATH` with the running Node's folder first, the registry from
    `npm_config_registry` or `NPM_CONFIG_REGISTRY` in `env`, and npm's own
    settings (on Windows also the few variables Node adds to every child). npm
    reads no user, global or project `.npmrc`, and its cache and logs lie in the
    temp folder. What follows from that, and what it is not:
    -   Proxy variables (`HTTPS_PROXY`), `NODE_EXTRA_CA_CERTS` and a registry or
        token set in an `.npmrc` are dropped too, so a registry that needs one of
        them cannot be used.
    -   Every `siteFiles` call starts with an empty npm cache and downloads
        everything again. npm retries a failed request once, not twice.
    -   A GitHub starter (`https://github.com/…`) still goes through git, which
        may use the account's SSH keys.
    -   It is no sandbox: npm runs as the same user, with the same access to the
        disk and the network.
-   **`copyStarter`** copies a local starter into the temp folder and reads it
    from there only, so a link in it cannot lead a read out of that folder.
    `node_modules` and symlinks are left out of the copy; the starter's folder
    itself may be a symlink. A downloaded starter is not copied: it lies in a
    temp folder anyway, and symlinks in it are always removed.

None of the three checks the starter itself: its `dependencies` go to npm as
they stand, `file:` paths, git and URLs included.

### `pluginFiles` on a server

`pluginFiles` takes two of these options, `lockfileTimeout` and `isolateNpm`.
They work as for `siteFiles`, with these differences:

-   **`lockfileTimeout`** limits the step in which npm resolves the plugin
    (`npm install <pkg> --package-lock-only`). The plugin's download after it is
    bounded by `signal` only. When npm fails or runs out of time in that step,
    the message starts with `Resolving <pkg> failed: ` and the error keeps its
    `code`: `registry_timeout`, `registry_failed`, or `ENOENT` for an npm that
    cannot be started, with the child's own error as `cause` for the last two.
-   **`isolateNpm`** covers both npm calls, the resolving and the download. It
    takes only `PATH` and the registry from `env`. **Do not turn it on when you
    use `env` to restrict npm**, for example with a dead proxy that lets npm reach
    the registry only, or with git settings that switch git off: those variables
    are dropped like all others, and the restriction with them.

## Migrating a cloned (legacy) site

Older Nera sites were git clones that vendored the engine under `src/`. Inside
such a site run:

```bash
nera update --migrate
```

It adds `@nera-static/nera`, rewrites the scripts, removes the vendored `src/`
engine and root `index.js`, and installs — leaving your `pages/`, `config/` and
`theme/` untouched. Local plugins in `src/plugins/` are moved to `plugins/`;
add this to `config/app.yaml` so the engine discovers them there:

```yaml
folders:
  plugins: ./plugins
```

A root `views/` and `assets/` (no `theme/` folder) keeps rendering but prints a
deprecation warning — move them to `theme/views/` and `theme/assets/`, the
layout `nera new` scaffolds.

## Requirements

Node.js 22.12 or later (its bundled npm 10.9 or later).

## License

MIT
