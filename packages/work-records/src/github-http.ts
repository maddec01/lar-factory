// Re-export the shared Node-only GitHub HTTP client so existing `@lar-factory/work-records/github-http` imports
// and `setDefaultGitHubHttpClient` configure the single shared default client across packages.
export * from '@lar-factory/shared/github-http';
