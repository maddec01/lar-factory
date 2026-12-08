import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vite-plus/test';

import { structureProvider } from './tracker-sync.ts';

const dirs: string[] = [];

afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fake(command: 'gh' | 'az', initial: object) {
    const dir = mkdtempSync(join(tmpdir(), 'spec-provider-'));

    dirs.push(dir);

    const state = join(dir, 'state.json');

    writeFileSync(state, JSON.stringify(initial));

    const file = join(dir, command);
    const calls = join(dir, 'calls.jsonl');

    writeFileSync(calls, '');
    writeFileSync(
        file,
        `#!${process.execPath}
import {appendFileSync,readFileSync,writeFileSync} from 'node:fs';
const path=${JSON.stringify(state)};const state=JSON.parse(readFileSync(path,'utf8'));const args=process.argv.slice(2);
appendFileSync(${JSON.stringify(calls)},JSON.stringify(args)+'\\n');
let result;
if(${JSON.stringify(command)}==='gh'){
  if(args[0]==='auth' && args[1]==='token'){
    if(args[2]!=='--hostname'||args[3]!=='github.com'){process.stderr.write('expected --hostname github.com');process.exit(1);}
    process.stdout.write('spec-test-token\\n');process.exit(0);
  }
  const apiPath=args.find(arg=>arg.startsWith('repos/')) ?? '';
  const body=args.includes('--input') ? JSON.parse(readFileSync(0,'utf8')) : null;
  if(apiPath.includes('/collaborators/'))result={permission:state.permission};
  else if(args.includes('PATCH')){state.body=body.body;state.updated_at='2';result=state;}
  else result=state;
}else{
  if(args[0]==='rest'){
    const patch=JSON.parse(readFileSync(args[args.indexOf('--body')+1].slice(1),'utf8'));state.patch=patch;
    if(patch[0].value!==state.rev)process.exit(1);
    for(const op of patch.slice(1))state.fields[op.path.slice('/fields/'.length)]=op.value;
    state.rev++;result=state;
  }else result={value:[state]};
}
writeFileSync(path,JSON.stringify(state));process.stdout.write(JSON.stringify(result));
`,
    );
    chmodSync(file, 0o755);
    vi.stubEnv(command === 'gh' ? 'GH_PATH' : 'AZ_PATH', file);

    const httpGets: string[] = [];

    if (command === 'gh') {
        vi.stubEnv('GH_TOKEN', '');
        vi.stubEnv('GITHUB_TOKEN', '');
        vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
            const current = JSON.parse(readFileSync(state, 'utf8'));

            if (url === 'https://api.github.com/graphql' && (init?.method ?? 'GET').toUpperCase() === 'POST') {
                return new Response(
                    JSON.stringify({
                        data: {
                            repository: {
                                issue: {
                                    body: current.historyBody ?? current.body,
                                    title: current.historyTitle ?? current.title,
                                    editor: { login: current.editor },
                                    timelineItems: { nodes: [{ actor: { login: current.titleEditor } }] },
                                },
                            },
                        },
                    }),
                    { status: 200, headers: { 'content-type': 'application/json' } },
                );
            }

            if (url.startsWith('https://api.github.com/repos/')) {
                const method = (init?.method ?? 'GET').toUpperCase();

                if (method === 'PATCH') {
                    const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
                        body?: string;
                        title?: string;
                    };

                    if (body.body !== undefined) current.body = body.body;

                    if (body.title !== undefined) current.title = body.title;

                    current.updated_at = '2';
                    writeFileSync(state, JSON.stringify(current));

                    return new Response(JSON.stringify(current), {
                        status: 200,
                        headers: { 'content-type': 'application/json' },
                    });
                }

                httpGets.push(url);

                const payload = url.includes('/collaborators/') ? { permission: current.permission } : current;

                return new Response(JSON.stringify(payload), {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                });
            }

            throw new Error(`Unexpected fetch ${url}`);
        });
    }

    return {
        read: () => JSON.parse(readFileSync(state, 'utf8')),
        change: (value: object) => writeFileSync(state, JSON.stringify(value)),
        httpGets: () => [...httpGets],
        calls: () =>
            readFileSync(calls, 'utf8')
                .split('\n')
                .filter(Boolean)
                .map((line) => JSON.parse(line) as string[]),
    };
}

test('GitHub reads body and title editor permissions, and a Spec write patches the issue body itself', async () => {
    vi.stubEnv('GH_HOST', 'ghe.example.com');

    const f = fake('gh', {
        number: 7,
        body: 'Authored.',
        title: 'Work',
        updated_at: '1',
        editor: 'member',
        titleEditor: 'member',
        permission: 'write',
    });
    const provider = structureProvider();
    const ticket = await provider.readSpec!('example/widget', 7);

    expect(ticket).toMatchObject({ body: 'Authored.', editorWrite: true, titleEditorWrite: true });
    await provider.replaceSpec!(ticket, 'Gated Spec.');
    expect(f.read().body).toBe('Gated Spec.');
    f.change({ ...f.read(), permission: 'read' });
    expect(await provider.readSpec!('example/widget', 7)).toMatchObject({
        editorWrite: false,
        titleEditorWrite: false,
    });

    const apiCalls = f.calls().filter((args) => args[0] === 'api');

    expect(apiCalls).toEqual([]);
    expect(f.httpGets()).toContain('https://api.github.com/repos/example/widget/issues/7');
    expect(f.httpGets()).toContain('https://api.github.com/repos/example/widget/collaborators/member/permission');
});

test('GitHub rereads just before PATCH and refuses a concurrent title or body change', async () => {
    const f = fake('gh', { number: 7, body: 'Authored.', title: 'Work', updated_at: '1', permission: 'write' });
    const provider = structureProvider();
    const ticket = await provider.readSpec!('example/widget', 7);

    f.change({ ...f.read(), body: 'Concurrent edit.' });
    await expect(provider.replaceSpec!(ticket, 'Gated Spec.')).rejects.toThrow('changed before');
    expect(f.read().body).toBe('Concurrent edit.');
});

test('Azure Bug Spec writes test the revision and patch Repro Steps while leaving Description metadata intact', async () => {
    const f = fake('az', {
        id: 7,
        rev: 12,
        fields: {
            'System.Title': 'Bug',
            'System.WorkItemType': 'Bug',
            'System.Description': 'Managed structure and other text.',
            'Microsoft.VSTS.TCM.ReproSteps': '<p>Reproduce.</p>',
        },
    });

    vi.stubEnv('LAR_FACTORY_AZURE_READ_ONLY', '0');

    const provider = structureProvider();
    const ticket = await provider.readSpec!('example/Project/widget', 7);

    expect(ticket).toMatchObject({
        body: '<p>Reproduce.</p>',
        bodyField: 'Microsoft.VSTS.TCM.ReproSteps',
        version: '12',
    });

    const written = await provider.replaceSpec!(ticket, '<h2>Spec</h2>');

    expect(written).toMatchObject({ body: '<h2>Spec</h2>', version: '13' });
    expect(f.read().patch).toEqual([
        { op: 'test', path: '/rev', value: 12 },
        { op: 'add', path: '/fields/Microsoft.VSTS.TCM.ReproSteps', value: '<h2>Spec</h2>' },
    ]);
    expect(f.read().fields['System.Description']).toBe('Managed structure and other text.');
});

test('provenance never attests to mismatched history', async () => {
    fake('gh', {
        number: 7,
        body: 'New bytes.',
        title: 'Work',
        updated_at: '1',
        editor: 'member',
        titleEditor: 'member',
        permission: 'write',
        historyBody: 'Racing body.',
    });

    const read = await structureProvider().readSpec!('example/widget', 7, { body: 'Old bytes.', title: 'Work' });

    expect(read.editorWrite).toBeUndefined();
    expect(read.titleEditorWrite).toBeUndefined();
});
