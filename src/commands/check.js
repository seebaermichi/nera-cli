import {
    validateOutput,
    checkExternalLinks,
    hasErrors,
    formatOutputResults,
    formatExternalResults,
} from '@nera-static/validate'
import { runJson, VALIDATOR_ENVELOPE } from '../json-output.js'

// Check the built output in public/ — links, accessibility, privacy and
// legal-notice hints — and print the results. `nera validate` checks the
// sources; this checks what the build produced, so it needs a build first:
// validateOutput throws "run `nera build` first" when public/ is missing or
// holds no HTML. Returns the exit code (1 on any error, 0 otherwise), like
// runValidate. With `json`, it prints one JSON object instead, the error
// included (see json-output.js). With `external`, the only mode that uses the
// network, it also reports the links to other sites and returns a promise of
// the exit code.
export function runCheck({ cwd = process.cwd(), json = false, external = false } = {}) {
    if (external) return json ? runExternalJson(cwd) : runExternalText(cwd)
    if (json) return runJson(() => validateOutput({ cwd }))
    return printCheck(cwd)
}

function printCheck(cwd) {
    const results = validateOutput({ cwd })
    console.log(formatOutputResults(results))
    return hasErrors(results) ? 1 : 0
}

// The normal report first, then the external one. Another site's server must
// not decide about this one, so the exit code is the normal check's, also when
// the external check itself fails.
async function runExternalText(cwd) {
    const exitCode = printCheck(cwd)
    try {
        console.log(`\n${formatExternalResults(await checkExternalLinks({ cwd }))}`)
    } catch (error) {
        console.error('\n❌ The external links could not be checked:', error.message)
    }
    return exitCode
}

// The same as one object: `{ ok, results }` plus `external`, and
// `externalError` when the external check itself failed. `ok` and the exit code
// come from `results` alone.
function runExternalJson(cwd) {
    return runJson(async () => {
        const results = validateOutput({ cwd })
        try {
            return { results, external: await checkExternalLinks({ cwd }) }
        } catch (error) {
            return { results, external: [], externalError: error.message }
        }
    }, EXTERNAL_ENVELOPE)
}

const EXTERNAL_ENVELOPE = {
    success: ({ results, ...external }) => ({ ...VALIDATOR_ENVELOPE.success(results), ...external }),
    failure: (error) => ({ ...VALIDATOR_ENVELOPE.failure(error), external: [] }),
}
