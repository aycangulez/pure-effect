// @ts-check

/**
 * Generates the task index in RULES.md, which ships in the package so an agent that sees only node_modules finds the
 * rules for writing a flow and where the guides cover each task. The rules themselves are written by hand in RULES.md,
 * between its markers, and kept as they are; the rest of the file comes from the list below. Run `npm run generate`
 * after editing the list; a test fails when RULES.md and this output differ.
 */

import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as prettier from 'prettier';

export const BEGIN = '<!-- rules:start -->';
export const END = '<!-- rules:end -->';

const rulesPath = fileURLToPath(new URL('../RULES.md', import.meta.url));

/** The guides, which teach what the README only introduces. */
export const GUIDES = [
    'guides/writing-flows.md',
    'guides/testing.md',
    'guides/failures.md',
    'guides/typescript.md',
    'guides/time-travel.md',
    'guides/recording.md',
    'guides/hooks.md'
];

/** Each task, and the headings in a guide that cover it, by their text as written. */
const TASKS = /** @type {[string, string[]][]} */ ([
    ['Test a decision or a branch without mocks', ['Testing Without Mocks']],
    [
        'Run a whole flow in a test from a table of answers, a retry that fails and then succeeds included',
        ['Testing a whole flow']
    ],
    ['Write a flow that reads like `async` code', ['Generators and Pipelines']],
    ['Port an `async` function, `try`/`catch` included', ['Coming from async/await', 'Translating `try`/`catch`']],
    ['Read request values such as a tenant or a request ID', ['Passing Runtime Context']],
    ['Test what a Command sends, such as a URL or a query', ['Testing what a Command sends']],
    ['Retry a flaky call, or only some of its errors', ['Retrying Transient Failures', 'Which Errors Are Data']],
    ['Wait as long as a server asks before trying again', ['Waiting as long as the server asks']],
    ['Run steps at the same time, with a limit', ['Running Effects in Parallel']],
    ['Undo earlier steps when a later one fails', ['Undoing work when a flow fails']],
    ['Check that an undo is safe', ['Is your undo safe?']],
    ['Try something else when a flow ends in a `Failure`', ['Trying something else after a `Failure`']],
    ['Undo what succeeded when a branch fails', ['Undoing what succeeded when a branch fails']],
    ['Check a rule over every way a flow can fail', ['Checking every way a flow can fail']],
    ['Loop over a list', ['Writing Loops']],
    ["End a flow early with a result that isn't an error", ['Ending a flow early without an error']],
    ['Record every run in production', ['Recording in Production']],
    ['Find out what a killed process was doing', ['Seeing what a crashed run was doing']],
    ['Keep secrets out of a trace', ['Keeping secrets out of a trace']],
    ['Keep traces small', ['Keeping traces small']],
    ['Turn a production incident into a test', ['Time-Travel Debugging']],
    ['Prove a fix with a recorded trace', ["Proving a fix that changes the flow's shape"]],
    ['Check that a replay decides what the recorded run decided', ['Checking that a replay ends the same way']],
    ['Log each step, or alert on a failed undo', ['Logging, metrics and alerts']],
    ['Add telemetry', ['Tracing with OpenTelemetry']],
    ["Type a flow's errors and context", ['TypeScript: Typed Errors and Context']],
    ['Handle every error a flow can end with, in TypeScript', ['Handling every error']],
    ['Test a flow in TypeScript', ['Testing a flow in TypeScript']]
]);

/**
 * The anchor GitHub gives a heading: lowercased, with everything but letters, digits, spaces, `-` and `_` removed,
 * and spaces turned into `-`.
 * @param {string} heading
 */
export const githubAnchor = (heading) =>
    heading
        .toLowerCase()
        .replace(/[^\p{L}\p{N} _-]/gu, '')
        .replace(/ /g, '-');

/**
 * Every anchor a file's headings get, skipping `#` lines inside fenced code. A repeated heading gets `-1`, `-2`
 * and so on, as on GitHub.
 * @param {string} markdown
 */
export const headingAnchors = (markdown) => {
    /** @type {Map<string, number>} */
    const seen = new Map();
    /** @type {string[]} */
    const anchors = [];
    for (const match of markdown.matchAll(/^(#+) (.*)$|```[\s\S]*?```/gm)) {
        if (!match[1]) continue;
        const anchor = githubAnchor(match[2]);
        const count = seen.get(anchor) ?? 0;
        anchors.push(count === 0 ? anchor : `${anchor}-${count}`);
        seen.set(anchor, count + 1);
    }
    return anchors;
};

/**
 * The rules list between the markers in RULES.md.
 * @param {string} text
 */
export const rulesSection = (text) => {
    const start = text.indexOf(BEGIN);
    const end = text.indexOf(END);
    if (start === -1 || end < start || text.indexOf(BEGIN, start + 1) !== -1 || text.indexOf(END, end + 1) !== -1) {
        throw new Error(`RULES.md needs exactly one '${BEGIN}' ... '${END}' block.`);
    }
    return text.slice(start + BEGIN.length, end).trim();
};

/**
 * The text of RULES.md: the rules it holds, and the task index built from the guides.
 * @param {string} current - RULES.md as it stands
 * @param {Record<string, string>} guides - Each guide's text, by its file name
 */
export async function rulesFile(current, guides) {
    const fileOf = (/** @type {string} */ anchor) => {
        const file = Object.keys(guides).find((name) => headingAnchors(guides[name]).includes(anchor));
        if (file === undefined) throw new Error(`No guide has a heading with the anchor '${anchor}'.`);
        return file;
    };
    const link = (/** @type {string} */ heading) => {
        const anchor = githubAnchor(heading);
        return `[${heading}](${fileOf(anchor)}#${anchor})`;
    };
    const tasks = TASKS.map(([task, headings]) => `- ${task}: ${headings.map(link).join(', ')}`);
    const source = [
        '# Rules for Writing a Pure Effect Flow',
        '<!-- Edit the rules here. The rest is written by scripts/rules-file.js: edit that, then run npm run generate. -->',
        'Thirteen rules cover most of what goes wrong when writing a flow. The index after them says which guide covers each task.',
        '## Rules',
        `${BEGIN}\n\n${rulesSection(current)}\n\n${END}`,
        '## Find It by Task',
        tasks.join('\n')
    ].join('\n\n');
    const options = (await prettier.resolveConfig(rulesPath)) ?? {};
    return prettier.format(source, { ...options, parser: 'markdown' });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const guides = Object.fromEntries(
        await Promise.all(
            GUIDES.map(async (name) => [name, await readFile(new URL(`../${name}`, import.meta.url), 'utf8')])
        )
    );
    const current = await readFile(rulesPath, 'utf8');
    const generated = await rulesFile(current, guides);
    if (generated === current) {
        console.log('RULES.md: already up to date.');
    } else {
        await writeFile(rulesPath, generated);
        console.log('RULES.md: written.');
    }
}
