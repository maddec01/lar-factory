import type { LinkedPr } from '@lar-factory/shared';
import type { PrLoopState } from '@lar-factory/work-records';
import { readGithubPrLoop as read, type ReadGithubPrLoopOptions } from '@lar-factory/work-records/pr-review';

import { boardGitHubHttpClient, gh } from './github.ts';

export type { PrLoopRead } from '@lar-factory/work-records/pr-review';
export const readGithubPrLoop = (
    repo: string,
    number: number,
    pr: LinkedPr,
    previous: PrLoopState,
    run?: (args: string[]) => Promise<string>,
    options?: ReadGithubPrLoopOptions,
) => read(repo, number, pr, previous, run ?? gh, options ?? (run ? undefined : { httpClient: boardGitHubHttpClient }));
