// In-process GitHub REST conditional-GET client. Reuses one memory-only token so idle polling starts no `gh` processes.
import { providerCommand } from '@lar-factory/shared/provider-command';

const GITHUB_API_ORIGIN = 'https://api.github.com';
const GITHUB_API_VERSION = '2022-11-28';
const DEFAULT_TIMEOUT_MS = 30_000;
const USER_AGENT = 'lar-factory';
const RATE_LIMIT_TEXT = /rate limit|too many requests|abuse detection/i;

/** A REST answer and the ETag to ask for it again with. */
export interface Tagged<T> {
    etag: string | undefined;
    body: T;
}

export interface GitHubHttpClient {
    /**
     * Reads JSON at a GitHub REST path, or null on HTTP 304 when unchanged since `etag`.
     * Resolves a token from GH_TOKEN, GITHUB_TOKEN, or one `gh auth token` call, caching it in memory.
     * On HTTP 401, invalidates the cached token, reloads once, and retries once.
     */
    getIfChanged<T>(path: string, etag?: string): Promise<Tagged<T> | null>;
}

export interface GitHubHttpClientOptions {
    fetch?: typeof globalThis.fetch;
    env?: NodeJS.ProcessEnv;
    readGhToken?: () => Promise<string>;
    parseJson?: (text: string) => unknown;
    timeoutMs?: number;
}

function githubApiUrl(path: string): string {
    const normalized = path.replace(/^\/+/, '');
    const url = new URL(`${GITHUB_API_ORIGIN}/${normalized}`);

    if (url.origin !== GITHUB_API_ORIGIN) throw new Error(`Unsupported GitHub API path: ${path}`);

    return url.href;
}

async function responseErrorDetail(response: Response): Promise<string> {
    const raw = (await response.text().catch(() => '')).trim();
    let bodyMessage = '';

    if (raw) {
        try {
            const parsed = JSON.parse(raw) as { message?: unknown };

            bodyMessage = typeof parsed.message === 'string' ? parsed.message.trim() : raw.slice(0, 300);
        } catch {
            bodyMessage = raw.slice(0, 300);
        }
    }

    const rateLimited =
        response.status === 429 ||
        (response.status === 403 &&
            (response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after')));

    if (rateLimited && !RATE_LIMIT_TEXT.test(bodyMessage))
        return bodyMessage ? `rate limit exceeded (${bodyMessage})` : 'rate limit exceeded';

    return bodyMessage;
}

async function defaultReadGhToken(): Promise<string> {
    return providerCommand('gh', ['auth', 'token']);
}

export function createGitHubHttpClient(options: GitHubHttpClientOptions = {}): GitHubHttpClient {
    const fetchFn = options.fetch ?? ((...args: Parameters<typeof globalThis.fetch>) => globalThis.fetch(...args));
    const env = options.env ?? process.env;
    const readGhToken = options.readGhToken ?? defaultReadGhToken;
    const parseJson = options.parseJson ?? ((text: string) => JSON.parse(text));
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const usesDefaultGhToken = options.readGhToken === undefined;

    let cachedToken: string | null = null;
    let cachedSource: 'env' | 'gh' | null = null;
    let cachedGhPath: string | undefined;
    let pendingToken: Promise<string> | null = null;

    const loadToken = (): Promise<string> => {
        const fromEnv = env.GH_TOKEN?.trim() || env.GITHUB_TOKEN?.trim() || '';

        if (fromEnv) {
            cachedToken = fromEnv;
            cachedSource = 'env';
            cachedGhPath = env.GH_PATH;

            return Promise.resolve(fromEnv);
        }

        if (cachedSource === 'env' || (usesDefaultGhToken && cachedSource === 'gh' && cachedGhPath !== env.GH_PATH)) {
            cachedToken = null;
            cachedSource = null;
        }

        if (cachedToken !== null) return Promise.resolve(cachedToken);

        if (pendingToken !== null) return pendingToken;

        const ghPath = env.GH_PATH;

        pendingToken = readGhToken()
            .then((raw) => {
                const token = raw.trim();

                if (!token) throw new Error('gh auth token returned an empty token.');

                cachedToken = token;
                cachedSource = 'gh';
                cachedGhPath = ghPath;

                return token;
            })
            .finally(() => {
                pendingToken = null;
            });

        return pendingToken;
    };

    const request = async (url: string, etag: string | undefined, token: string): Promise<Response> => {
        const headers: Record<string, string> = {
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': GITHUB_API_VERSION,
            Authorization: `Bearer ${token}`,
            'User-Agent': USER_AGENT,
            ...(etag ? { 'If-None-Match': etag } : {}),
        };

        return fetchFn(url, {
            method: 'GET',
            headers,
            signal: AbortSignal.timeout(timeoutMs),
        });
    };

    return {
        async getIfChanged<T>(path: string, etag?: string): Promise<Tagged<T> | null> {
            const url = githubApiUrl(path);
            let token = await loadToken();
            let response = await request(url, etag, token);

            if (response.status === 401) {
                await response.body?.cancel().catch(() => {});

                if (cachedToken === token) cachedToken = null;

                token = await loadToken();
                response = await request(url, etag, token);
            }

            if (response.status === 304) {
                await response.body?.cancel().catch(() => {});

                return null;
            }

            if (response.status === 200) {
                const text = await response.text();
                const responseEtag = response.headers.get('etag')?.trim() || undefined;

                return {
                    etag: responseEtag,
                    body: parseJson(text) as T,
                };
            }

            const detail = await responseErrorDetail(response);

            throw new Error(`GitHub API GET ${path} failed: HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
        },
    };
}

/** Shared in-process client for callers that use default `GH_PATH` token lookup. */
export const defaultGitHubHttpClient = createGitHubHttpClient();
