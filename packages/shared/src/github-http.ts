// Node-only in-process GitHub HTTP client for REST reads/writes and GraphQL reads.
// Reuses one memory-only token so board refreshes, polling and REST writes start no per-call `gh` processes.
import { providerCommand } from './provider-command.ts';

const GITHUB_API_ORIGIN = 'https://api.github.com';
const GITHUB_GRAPHQL_URL = `${GITHUB_API_ORIGIN}/graphql`;
const GITHUB_API_VERSION = '2022-11-28';
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_PAGES = 100;
const MAX_ERROR_RESPONSE_BYTES = 64 * 1024;
const MAX_SAME_ORIGIN_REDIRECTS = 3;
const USER_AGENT = 'lar-factory';
const RATE_LIMIT_TEXT = /rate limit|too many requests|abuse detection/i;
/** Visible ASCII only; rejects whitespace and control characters that could inject headers or leak in Fetch errors. */
const VALID_TOKEN = /^[\x21-\x7e]+$/;
const LINK_ENTRY = /<([^>]+)>((?:\s*;\s*[^=,;"<>\s]+(?:\s*=\s*(?:"[^"]*"|[^,;]*))?)*)/g;
const REL_PARAM = /;\s*rel\s*=\s*(?:"([^"]*)"|([^\s;,]+))/i;

/** A REST answer and the ETag to ask for it again with. */
export interface Tagged<T> {
    etag: string | undefined;
    body: T;
}

export interface GitHubPagesOptions {
    /** Maximum number of HTTP pages to fetch before throwing. Defaults to 100. */
    maxPages?: number;
    /** Maximum cumulative decoded response bytes across all pages before throwing. Defaults to the client's maxResponseBytes. */
    maxTotalBytes?: number;
}

export type GitHubGraphqlVariables = Record<string, string | number | string[] | null | undefined>;

export interface GitHubGraphqlOptions {
    /** Return parsed `{ data, errors }` when `data` is present alongside `errors`, instead of throwing. */
    allowPartialData?: boolean;
}

export interface GitHubMutationOptions {
    /** Runs before retrying a mutation after HTTP 401 token refresh, e.g. to recheck a precondition. */
    beforeRetry?: () => Promise<void>;
}

export interface GitHubHttpClient {
    /**
     * Reads JSON at a GitHub REST path pinned to `https://api.github.com`.
     * Resolves a token from GH_TOKEN, GITHUB_TOKEN, or one `gh auth token --hostname github.com` call, caching it in memory.
     * On HTTP 401, invalidates the cached token, reloads once, and retries once.
     */
    get<T>(path: string): Promise<T>;
    /**
     * Reads JSON and response headers at a GitHub REST path pinned to `https://api.github.com`,
     * for callers that inspect response headers such as `x-oauth-scopes`.
     */
    getWithHeaders<T>(path: string): Promise<{ body: T; headers: Headers }>;
    /**
     * Follows `Link` header `rel="next"` pagination from a GitHub REST path, returning one parsed JSON payload
     * per HTTP page. Rejects off-origin `Link` URLs and enforces a bounded page count.
     */
    getPages<T>(path: string, options?: GitHubPagesOptions): Promise<T[]>;
    /**
     * Reads JSON at a GitHub REST path, or null on HTTP 304 when unchanged since `etag`.
     * Resolves a token from GH_TOKEN, GITHUB_TOKEN, or one `gh auth token --hostname github.com` call, caching it in memory.
     * On HTTP 401, invalidates the cached token, reloads once, and retries once.
     */
    getIfChanged<T>(path: string, etag?: string): Promise<Tagged<T> | null>;
    /**
     * Posts a GraphQL read query and variables to `https://api.github.com/graphql`.
     * Reuses the memory-only token cache, retries once on HTTP 401, rejects redirects on POST,
     * and fails on HTTP errors or GraphQL `errors` unless `allowPartialData` is set and `data` is present.
     */
    graphql<T>(query: string, variables?: GitHubGraphqlVariables, options?: GitHubGraphqlOptions): Promise<T>;
    /**
     * Sends a REST POST request to a GitHub API path pinned to `https://api.github.com`.
     * Reuses the memory-only token cache, retries once on HTTP 401, rejects 3xx redirects,
     * accepts HTTP 200, 201 and 204 responses, and returns `undefined` on 204 or empty bodies.
     */
    post<T = unknown>(path: string, body?: unknown, options?: GitHubMutationOptions): Promise<T | undefined>;
    /**
     * Sends a REST PATCH request to a GitHub API path pinned to `https://api.github.com`.
     * Reuses the memory-only token cache, retries once on HTTP 401, rejects 3xx redirects,
     * accepts HTTP 200, 201 and 204 responses, and returns `undefined` on 204 or empty bodies.
     */
    patch<T = unknown>(path: string, body?: unknown, options?: GitHubMutationOptions): Promise<T | undefined>;
    /**
     * Sends a REST DELETE request to a GitHub API path pinned to `https://api.github.com`.
     * Reuses the memory-only token cache, retries once on HTTP 401, rejects 3xx redirects,
     * accepts HTTP 200, 201 and 204 responses, and returns `undefined` on 204 or empty bodies.
     */
    delete<T = undefined>(path: string, body?: unknown, options?: GitHubMutationOptions): Promise<T | undefined>;
    /** Clears any cached in-memory token, e.g. after local `gh` logout or account switch. */
    clearCache(): void;
}

export interface GitHubHttpClientOptions {
    fetch?: typeof globalThis.fetch;
    env?: NodeJS.ProcessEnv;
    readGhToken?: () => Promise<string>;
    parseJson?: (text: string) => unknown;
    timeoutMs?: number;
    maxResponseBytes?: number;
}

function githubApiUrl(path: string): string {
    const normalized = path.replace(/^\/+/, '');
    const url = new URL(`${GITHUB_API_ORIGIN}/${normalized}`);

    if (url.origin !== GITHUB_API_ORIGIN) throw new Error(`Unsupported GitHub API path: ${path}`);

    return url.href;
}

function nextPageUrl(linkHeader: string | null, currentUrl: string, path: string): string | null {
    if (!linkHeader) return null;

    for (const match of linkHeader.matchAll(LINK_ENTRY)) {
        const rawTarget = match[1]?.trim();
        const params = match[2] ?? '';
        const relMatch = REL_PARAM.exec(params);
        const rel = (relMatch?.[1] ?? relMatch?.[2] ?? '').toLowerCase();

        if (!rel.split(/\s+/).includes('next')) continue;

        if (!rawTarget) throw new Error(`GitHub API GET ${path} failed: invalid Link header URL`);

        let parsed: URL;

        try {
            parsed = new URL(rawTarget, currentUrl);
        } catch {
            throw new Error(`GitHub API GET ${path} failed: invalid Link header URL`);
        }

        if (parsed.origin !== GITHUB_API_ORIGIN)
            throw new Error(`GitHub API GET ${path} failed: blocked off-origin Link URL`);

        return parsed.href;
    }

    return null;
}

function validateToken(raw: string): string {
    const token = raw.trim();

    if (!token) throw new Error('GitHub token is empty.');

    if (!VALID_TOKEN.test(token)) throw new Error('GitHub token contains invalid characters.');

    return token;
}

function isRedirect(status: number): boolean {
    return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

async function readBoundedText(
    response: Response,
    maxBytes: number,
    overflow: { mode: 'throw'; errorMessage: string } | { mode: 'truncate' },
): Promise<{ text: string; bytes: number }> {
    const reader = response.body?.getReader();

    if (!reader) {
        if (overflow.mode === 'truncate') {
            const text = (await response.text().catch(() => '')).slice(0, maxBytes);

            return { text, bytes: Buffer.byteLength(text, 'utf8') };
        }

        const text = await response.text();
        const bytes = Buffer.byteLength(text, 'utf8');

        if (bytes > maxBytes) throw new Error(overflow.errorMessage);

        return { text, bytes };
    }

    const decoder = new TextDecoder();
    let totalBytes = 0;
    let text = '';

    try {
        for (;;) {
            const { done, value } = await reader.read();

            if (done) break;

            const remaining = maxBytes - totalBytes;

            if (value.byteLength > remaining) {
                if (overflow.mode === 'throw') {
                    await reader.cancel().catch(() => {});

                    throw new Error(overflow.errorMessage);
                }

                const slice = value.subarray(0, remaining);

                totalBytes += slice.byteLength;
                text += decoder.decode(slice, { stream: true });
                await reader.cancel().catch(() => {});
                break;
            }

            totalBytes += value.byteLength;
            text += decoder.decode(value, { stream: true });

            if (overflow.mode === 'truncate' && totalBytes >= maxBytes) {
                await reader.cancel().catch(() => {});
                break;
            }
        }

        text += decoder.decode();

        return { text, bytes: totalBytes };
    } catch (error) {
        if (overflow.mode === 'truncate') {
            await reader.cancel().catch(() => {});

            return { text, bytes: totalBytes };
        }

        throw error;
    } finally {
        reader.releaseLock();
    }
}

const readTextWithLimit = (
    response: Response,
    maxBytes: number,
    label: string,
    errorMessage = `${label} failed: response exceeded ${maxBytes} bytes.`,
): Promise<{ text: string; bytes: number }> => readBoundedText(response, maxBytes, { mode: 'throw', errorMessage });

const readTextUpTo = async (response: Response, maxBytes: number): Promise<string> =>
    (await readBoundedText(response, maxBytes, { mode: 'truncate' })).text;

const httpError = (message: string, status: number): Error & { status: number } =>
    Object.assign(new Error(message), { status });

async function responseErrorDetail(response: Response): Promise<string> {
    const raw = (await readTextUpTo(response, MAX_ERROR_RESPONSE_BYTES)).trim();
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

/** Returns rate-limit text when any GraphQL `errors` entry indicates a primary or secondary rate limit. */
export function graphqlRateLimitDetail(errors: readonly unknown[]): string | null {
    for (const entry of errors) {
        if (!entry || typeof entry !== 'object') continue;

        const { type, message } = entry as { type?: unknown; message?: unknown };
        const text = typeof message === 'string' ? message.trim() : '';
        const kind = typeof type === 'string' ? type.trim() : '';

        if (kind === 'RATE_LIMITED' || RATE_LIMIT_TEXT.test(text) || RATE_LIMIT_TEXT.test(kind)) {
            if (text && RATE_LIMIT_TEXT.test(text)) return text;

            return text ? `rate limit exceeded (${text})` : 'rate limit exceeded';
        }
    }

    return null;
}

function graphqlErrorsMessage(errors: readonly unknown[]): string {
    const rateLimit = graphqlRateLimitDetail(errors);
    const parts = errors
        .map((entry) => {
            if (typeof entry === 'string') return entry.trim();

            if (entry && typeof entry === 'object' && typeof (entry as { message?: unknown }).message === 'string')
                return (entry as { message: string }).message.trim();

            return '';
        })
        .filter(Boolean);
    const joined = parts.join('; ');

    if (rateLimit && !RATE_LIMIT_TEXT.test(joined)) return joined ? `${rateLimit}; ${joined}` : rateLimit;

    return joined || 'GraphQL request returned errors.';
}

async function defaultReadGhToken(): Promise<string> {
    return providerCommand('gh', ['auth', 'token', '--hostname', 'github.com']);
}

export function createGitHubHttpClient(options: GitHubHttpClientOptions = {}): GitHubHttpClient {
    const fetchFn = options.fetch ?? ((...args: Parameters<typeof globalThis.fetch>) => globalThis.fetch(...args));
    const env = options.env ?? process.env;
    const readGhToken = options.readGhToken ?? defaultReadGhToken;
    const parseJson = options.parseJson ?? ((text: string) => JSON.parse(text));
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    const usesDefaultGhToken = options.readGhToken === undefined;

    let cachedToken: string | null = null;
    let cachedSource: 'env' | 'gh' | null = null;
    let cachedGhPath: string | undefined;
    let pendingToken: Promise<string> | null = null;
    let cacheGeneration = 0;

    const clearCache = () => {
        cacheGeneration++;
        cachedToken = null;
        cachedSource = null;
        cachedGhPath = undefined;
        pendingToken = null;
    };

    const loadToken = (): Promise<string> => {
        const rawEnv = env.GH_TOKEN?.trim() ? env.GH_TOKEN : env.GITHUB_TOKEN?.trim() ? env.GITHUB_TOKEN : '';

        if (rawEnv) {
            const token = validateToken(rawEnv);

            cachedToken = token;
            cachedSource = 'env';
            cachedGhPath = env.GH_PATH;

            return Promise.resolve(token);
        }

        if (cachedSource === 'env' || (usesDefaultGhToken && cachedSource === 'gh' && cachedGhPath !== env.GH_PATH)) {
            clearCache();
        }

        if (cachedToken !== null) return Promise.resolve(cachedToken);

        if (pendingToken !== null) return pendingToken;

        const ghPath = env.GH_PATH;
        const generation = cacheGeneration;
        const lookup = readGhToken()
            .then((raw) => {
                const token = validateToken(raw);

                if (generation === cacheGeneration) {
                    cachedToken = token;
                    cachedSource = 'gh';
                    cachedGhPath = ghPath;
                }

                return token;
            })
            .finally(() => {
                if (pendingToken === lookup) pendingToken = null;
            });

        pendingToken = lookup;

        return lookup;
    };

    const request = async (
        initialUrl: string,
        path: string,
        etag: string | undefined,
        token: string,
    ): Promise<{ response: Response; url: string }> => {
        const headers: Record<string, string> = {
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': GITHUB_API_VERSION,
            Authorization: `Bearer ${token}`,
            'User-Agent': USER_AGENT,
            ...(etag ? { 'If-None-Match': etag } : {}),
        };
        let currentUrl = initialUrl;

        for (let redirects = 0; ; redirects++) {
            const response = await fetchFn(currentUrl, {
                method: 'GET',
                headers,
                redirect: 'manual',
                signal: AbortSignal.timeout(timeoutMs),
            });

            if (!isRedirect(response.status)) return { response, url: currentUrl };

            await response.body?.cancel().catch(() => {});

            const location = response.headers.get('location');

            if (!location) throw new Error(`GitHub API GET ${path} failed: HTTP ${response.status}: missing redirect`);

            const nextUrl = new URL(location, currentUrl);

            if (nextUrl.origin !== GITHUB_API_ORIGIN)
                throw new Error(`GitHub API GET ${path} failed: HTTP ${response.status}: blocked off-origin redirect`);

            if (redirects >= MAX_SAME_ORIGIN_REDIRECTS)
                throw new Error(`GitHub API GET ${path} failed: HTTP ${response.status}: too many redirects`);

            currentUrl = nextUrl.href;
        }
    };

    const withAuthRetry = async <T extends { response: Response }>(
        send: (token: string) => Promise<T>,
        beforeRetry?: () => Promise<void>,
    ): Promise<T> => {
        let token = await loadToken();
        let result = await send(token);

        if (result.response.status === 401) {
            await result.response.body?.cancel().catch(() => {});

            if (cachedToken === token) clearCache();

            if (beforeRetry) await beforeRetry();

            token = await loadToken();
            result = await send(token);
        }

        return result;
    };

    const getResponse = async <T>(
        url: string,
        labelPath: string,
        options?: { etag?: string; allowNotModified?: boolean; maxBytes?: number; overflowMessage?: string },
    ): Promise<{ body: T; headers: Headers; url: string; bytes: number } | null> => {
        const { response, url: finalUrl } = await withAuthRetry((token) =>
            request(url, labelPath, options?.etag, token),
        );

        if (options?.allowNotModified && response.status === 304) {
            await response.body?.cancel().catch(() => {});

            return null;
        }

        if (response.status === 200) {
            const { text, bytes } = await readTextWithLimit(
                response,
                options?.maxBytes ?? maxResponseBytes,
                `GitHub API GET ${labelPath}`,
                options?.overflowMessage,
            );

            return {
                body: parseJson(text) as T,
                headers: response.headers,
                url: finalUrl,
                bytes,
            };
        }

        const detail = await responseErrorDetail(response);

        throw httpError(
            `GitHub API GET ${labelPath} failed: HTTP ${response.status}${detail ? `: ${detail}` : ''}`,
            response.status,
        );
    };

    const requestGraphql = async (body: string, token: string): Promise<{ response: Response }> => {
        const response = await fetchFn(GITHUB_GRAPHQL_URL, {
            method: 'POST',
            headers: {
                Accept: 'application/vnd.github+json',
                'Content-Type': 'application/json',
                'X-GitHub-Api-Version': GITHUB_API_VERSION,
                Authorization: `Bearer ${token}`,
                'User-Agent': USER_AGENT,
            },
            body,
            redirect: 'manual',
            signal: AbortSignal.timeout(timeoutMs),
        });

        if (isRedirect(response.status)) {
            await response.body?.cancel().catch(() => {});

            throw new Error(`GitHub GraphQL POST failed: HTTP ${response.status}: redirects are not allowed`);
        }

        return { response };
    };

    const requestMutation = async (
        method: 'POST' | 'PATCH' | 'DELETE',
        url: string,
        path: string,
        body: string | undefined,
        token: string,
    ): Promise<{ response: Response }> => {
        const headers: Record<string, string> = {
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': GITHUB_API_VERSION,
            Authorization: `Bearer ${token}`,
            'User-Agent': USER_AGENT,
            ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        };
        const response = await fetchFn(url, {
            method,
            headers,
            ...(body !== undefined ? { body } : {}),
            redirect: 'manual',
            signal: AbortSignal.timeout(timeoutMs),
        });

        if (response.status >= 300 && response.status < 400) {
            await response.body?.cancel().catch(() => {});

            throw new Error(`GitHub API ${method} ${path} failed: HTTP ${response.status}: redirects are not allowed`);
        }

        return { response };
    };

    const mutate = async <T>(
        method: 'POST' | 'PATCH' | 'DELETE',
        path: string,
        body?: unknown,
        options?: GitHubMutationOptions,
    ): Promise<T | undefined> => {
        const url = githubApiUrl(path);
        const serializedBody = body === undefined ? undefined : JSON.stringify(body);
        const { response } = await withAuthRetry(
            (token) => requestMutation(method, url, path, serializedBody, token),
            options?.beforeRetry,
        );

        if (response.status === 204) {
            await response.body?.cancel().catch(() => {});

            return undefined;
        }

        if (response.status === 200 || response.status === 201) {
            const { text } = await readTextWithLimit(response, maxResponseBytes, `GitHub API ${method} ${path}`);

            if (!text.trim()) return undefined;

            return parseJson(text) as T;
        }

        const detail = await responseErrorDetail(response);

        throw httpError(
            `GitHub API ${method} ${path} failed: HTTP ${response.status}${detail ? `: ${detail}` : ''}`,
            response.status,
        );
    };

    return {
        clearCache,
        async get<T>(path: string): Promise<T> {
            return (await getResponse<T>(githubApiUrl(path), path))!.body;
        },
        async getWithHeaders<T>(path: string): Promise<{ body: T; headers: Headers }> {
            const { body, headers } = (await getResponse<T>(githubApiUrl(path), path))!;

            return { body, headers };
        },
        async getPages<T>(path: string, options?: GitHubPagesOptions): Promise<T[]> {
            const maxPages = options?.maxPages ?? DEFAULT_MAX_PAGES;
            const maxTotalBytes = options?.maxTotalBytes ?? maxResponseBytes;

            if (!Number.isInteger(maxPages) || maxPages < 1)
                throw new Error(`GitHub API GET ${path} failed: maxPages must be a positive integer.`);

            if (!Number.isInteger(maxTotalBytes) || maxTotalBytes < 1)
                throw new Error(`GitHub API GET ${path} failed: maxTotalBytes must be a positive integer.`);

            const pages: T[] = [];
            let currentUrl: string | null = githubApiUrl(path);
            let remainingBytes = maxTotalBytes;

            while (currentUrl !== null) {
                const pageLimit = Math.min(maxResponseBytes, remainingBytes);
                const overflowMessage =
                    remainingBytes < maxResponseBytes
                        ? `GitHub API GET ${path} failed: paginated response exceeded ${maxTotalBytes} bytes.`
                        : undefined;
                const {
                    body,
                    headers,
                    url: finalUrl,
                    bytes,
                } = (await getResponse<T>(currentUrl, path, {
                    maxBytes: pageLimit,
                    overflowMessage,
                }))!;

                remainingBytes -= bytes;
                pages.push(body);

                const nextUrl = nextPageUrl(headers.get('link'), finalUrl, path);

                if (nextUrl === null) break;

                if (pages.length >= maxPages)
                    throw new Error(`GitHub API GET ${path} failed: pagination exceeded ${maxPages} pages.`);

                if (remainingBytes <= 0)
                    throw new Error(
                        `GitHub API GET ${path} failed: paginated response exceeded ${maxTotalBytes} bytes.`,
                    );

                currentUrl = nextUrl;
            }

            return pages;
        },
        async getIfChanged<T>(path: string, etag?: string): Promise<Tagged<T> | null> {
            const result = await getResponse<T>(githubApiUrl(path), path, { etag, allowNotModified: true });

            if (!result) return null;

            return {
                etag: result.headers.get('etag')?.trim() || undefined,
                body: result.body,
            };
        },
        async graphql<T>(
            query: string,
            variables?: GitHubGraphqlVariables,
            options?: GitHubGraphqlOptions,
        ): Promise<T> {
            const requestBody = JSON.stringify(variables ? { query, variables } : { query });
            const { response } = await withAuthRetry((token) => requestGraphql(requestBody, token));

            if (response.status !== 200) {
                const detail = await responseErrorDetail(response);

                throw new Error(`GitHub GraphQL POST failed: HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
            }

            const { text } = await readTextWithLimit(response, maxResponseBytes, 'GitHub GraphQL POST');
            const parsed = parseJson(text) as { data?: unknown; errors?: unknown[] } | null;

            if (!parsed || typeof parsed !== 'object')
                throw new Error('GitHub GraphQL POST failed: invalid JSON payload.');

            if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
                if (options?.allowPartialData && parsed.data != null) return parsed as T;

                throw new Error(`GitHub GraphQL error: ${graphqlErrorsMessage(parsed.errors)}`);
            }

            return parsed as T;
        },
        post<T = unknown>(path: string, body?: unknown, options?: GitHubMutationOptions): Promise<T | undefined> {
            return mutate<T>('POST', path, body, options);
        },
        patch<T = unknown>(path: string, body?: unknown, options?: GitHubMutationOptions): Promise<T | undefined> {
            return mutate<T>('PATCH', path, body, options);
        },
        delete<T = undefined>(path: string, body?: unknown, options?: GitHubMutationOptions): Promise<T | undefined> {
            return mutate<T>('DELETE', path, body, options);
        },
    };
}

/** Shared in-process client for callers that use default `GH_PATH` token lookup. */
export const defaultGitHubHttpClient = createGitHubHttpClient();

export type DefaultGitHubHttpClient = Pick<
    GitHubHttpClient,
    'get' | 'getWithHeaders' | 'getPages' | 'getIfChanged' | 'graphql' | 'post' | 'patch' | 'delete'
>;

let sharedDefaultGitHubHttpClient: DefaultGitHubHttpClient = defaultGitHubHttpClient;

/** Returns the shared in-process GitHub HTTP client registered by the host process, or the default client. */
export function getDefaultGitHubHttpClient(): DefaultGitHubHttpClient {
    return sharedDefaultGitHubHttpClient;
}

/** Configures the shared GitHub HTTP client used by callers in the host process. */
export function setDefaultGitHubHttpClient(client: DefaultGitHubHttpClient): void {
    sharedDefaultGitHubHttpClient = client;
}
