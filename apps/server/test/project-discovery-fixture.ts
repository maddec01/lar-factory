// Spawned board fixtures supply project observations at the discovery seam, record launches at the launch seam,
// and answer conditional GitHub REST reads offline from FAKE_GH_STATE.
import { appendFileSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';

const realFetch = globalThis.fetch;

globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

    if (!url.startsWith('https://api.github.com/')) return realFetch(input, init);

    const stateFile = process.env.FAKE_GH_STATE;

    if (!stateFile) throw new Error(`Offline test blocked GitHub API request to ${url}`);

    appendFileSync(stateFile + '.http', JSON.stringify(['http-get', url]) + '\n');

    const options = JSON.parse(readFileSync(stateFile, 'utf8')) as { changes?: unknown[] };

    if (!options.changes) return new Response(null, { status: 304 });

    return new Response(JSON.stringify(options.changes), {
        status: 200,
        headers: {
            'content-type': 'application/json',
            etag: `W/"${options.changes.length}"`,
        },
    });
};

registerHooks({
    resolve(specifier, context, nextResolve) {
        if (specifier.endsWith('/item-execution.ts') && !context.parentURL?.endsWith('/execution-observations.ts'))
            return { url: new URL('./execution-observations.ts', import.meta.url).href, shortCircuit: true };

        if (specifier.endsWith('/execution-capabilities.ts'))
            return { url: new URL('./run-model-observations.ts', import.meta.url).href, shortCircuit: true };

        if (specifier.endsWith('/read-session.ts') && !context.parentURL?.endsWith('/read-session-observations.ts'))
            return { url: new URL('./read-session-observations.ts', import.meta.url).href, shortCircuit: true };

        if (specifier.endsWith('/launch-thread.ts'))
            return { url: new URL('./launch-observations.ts', import.meta.url).href, shortCircuit: true };

        if (specifier.endsWith('/repository-project-discovery.ts')) {
            return { url: new URL('./project-observations.ts', import.meta.url).href, shortCircuit: true };
        }

        return nextResolve(specifier, context);
    },
});
