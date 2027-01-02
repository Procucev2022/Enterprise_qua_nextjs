import { authClient } from './authClient';
import { logger } from './logger';

/**
 * Enterprise GraphQL Client for Next.js Frontend
 * Supports single queries, mutations, batched requests, and client caching.
 */

export interface GraphQLResponse<T = unknown> {
  data?: T;
  errors?: Array<{ message: string; locations?: unknown[]; path?: string[] }>;
}

function buildGraphQLHeaders(): Record<string, string> {
  const token = authClient.getToken();
  return {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

export class GraphQLClient {
  public endpoint: string;
  public cache: Map<string, { data: unknown; expiresAt: number }> = new Map();
  public defaultTTLMs: number = 30000;

  constructor(endpoint: string = '/api/graphql', defaultTTLMs: number = 30000) {
    this.endpoint = endpoint;
    this.defaultTTLMs = defaultTTLMs;
  }

  private generateKey(query: string, variables: Record<string, unknown> = {}): string {
    return `${query.trim()}::${JSON.stringify(variables || {})}`;
  }

  public async request<T = unknown>(
    query: string,
    variables: Record<string, unknown> = {},
    options: { useCache?: boolean; ttlMs?: number; operationName?: string } = {}
  ): Promise<GraphQLResponse<T>> {
    const useCache = options.useCache || false;
    const ttlMs = options.ttlMs || this.defaultTTLMs;
    const operationName = options.operationName;
    const cacheKey = this.generateKey(query, variables);

    if (useCache) {
      const cached = this.cache.get(cacheKey);
      if (cached && Date.now() < cached.expiresAt) {
        return { data: cached.data as T };
      }
    }

    try {
      const response = await fetch(this.endpoint, {
        method: 'POST',
        headers: buildGraphQLHeaders(),
        body: JSON.stringify({
          query,
          variables,
          operationName,
        }),
      });

      if (!response.ok) {
        throw new Error(`GraphQL HTTP error! status: ${response.status}`);
      }

      const result: GraphQLResponse<T> = await response.json();

      if (result.errors && result.errors.length > 0) {
        logger.warn('GraphQL Request Errors', { errors: result.errors }, 'GRAPHQL_CLIENT');
      }

      if (useCache && result.data && !result.errors) {
        this.cache.set(cacheKey, {
          data: result.data,
          expiresAt: Date.now() + ttlMs,
        });
      }

      return result;
    } catch (err: unknown) {
      logger.error('GraphQL Client Request Failed', { error: err, query }, 'GRAPHQL_CLIENT');
      return {
        errors: [{ message: err instanceof Error ? err.message : 'Network request failed' }],
      };
    }
  }

  public async query<T = unknown>(
    query: string,
    variables: Record<string, unknown> = {},
    options: { useCache?: boolean; ttlMs?: number; operationName?: string } = {}
  ): Promise<GraphQLResponse<T>> {
    return this.request<T>(query, variables, options);
  }

  public async mutate<T = unknown>(
    mutation: string,
    variables: Record<string, unknown> = {},
    operationName?: string
  ): Promise<GraphQLResponse<T>> {
    this.clearCache();
    return this.request<T>(mutation, variables, { useCache: false, operationName });
  }

  public async batchQuery<T = unknown>(
    operations: Array<{ query: string; variables?: Record<string, unknown>; operationName?: string }>
  ): Promise<Array<GraphQLResponse<T>>> {
    if (!operations || operations.length === 0) {
      return [];
    }

    try {
      const response = await fetch(this.endpoint, {
        method: 'POST',
        headers: buildGraphQLHeaders(),
        body: JSON.stringify(operations),
      });

      if (!response.ok) {
        throw new Error(`GraphQL batch HTTP error! status: ${response.status}`);
      }

      const results: Array<GraphQLResponse<T>> = await response.json();
      return results;
    } catch (err: unknown) {
      logger.error('GraphQL Batch Client Request Failed', { error: err }, 'GRAPHQL_CLIENT');
      return operations.map(() => ({
        errors: [{ message: err instanceof Error ? err.message : 'Network request failed' }],
      }));
    }
  }

  public clearCache(): void {
    this.cache.clear();
  }
}

export const graphqlClient = new GraphQLClient();
export default graphqlClient;
