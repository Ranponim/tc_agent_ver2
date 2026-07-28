import { aggregateAnalytics, collectAnalyticsDimensions } from "./aggregate.js";
import type { RuntimeAnalyticsMapper } from "./canonical.js";
import {
  analyticsCacheKey,
  DEFAULT_ANALYTICS_CACHE_TTL_MS
} from "./filters.js";
import type {
  AnalyticsDimensions,
  AnalyticsFilters,
  AnalyticsOverview,
  AnalyticsSnapshot
} from "./types.js";

export interface AnalyticsServiceOptions {
  load: () => Promise<AnalyticsSnapshot>;
  mappers?: readonly RuntimeAnalyticsMapper[];
  now?: () => number;
  ttlMs?: number;
  maxEntries?: number;
}

interface CachedValue<T> {
  expiresAt: number;
  value: T;
}

export class AnalyticsService {
  private readonly overviewCache = new Map<string, CachedValue<AnalyticsOverview>>();
  private dimensionsCache?: CachedValue<AnalyticsDimensions>;
  private invalidationVersion = 0;
  private readonly mappers: readonly RuntimeAnalyticsMapper[];
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly maxEntries: number;

  public constructor(private readonly options: AnalyticsServiceOptions) {
    this.mappers = options.mappers ?? [];
    this.now = options.now ?? Date.now;
    this.ttlMs = options.ttlMs ?? DEFAULT_ANALYTICS_CACHE_TTL_MS;
    this.maxEntries = options.maxEntries ?? 128;
  }

  public async overview(filters: AnalyticsFilters): Promise<AnalyticsOverview> {
    const key = analyticsCacheKey(filters);
    const now = this.now();
    this.pruneExpiredOverviews(now);
    const cached = this.overviewCache.get(key);
    if (cached) {
      this.overviewCache.delete(key);
      this.overviewCache.set(key, cached);
      return cached.value;
    }

    const version = this.invalidationVersion;
    const value = aggregateAnalytics(await this.options.load(), filters, this.mappers);
    if (version === this.invalidationVersion) {
      this.overviewCache.set(key, {
        expiresAt: this.now() + this.ttlMs,
        value
      });
      this.evictOverviewOverflow();
    }
    return value;
  }

  public async dimensions(): Promise<AnalyticsDimensions> {
    const now = this.now();
    if (this.dimensionsCache && this.dimensionsCache.expiresAt > now) {
      return this.dimensionsCache.value;
    }

    const version = this.invalidationVersion;
    const value = collectAnalyticsDimensions(await this.options.load(), this.mappers);
    if (version === this.invalidationVersion) {
      this.dimensionsCache = {
        expiresAt: this.now() + this.ttlMs,
        value
      };
    }
    return value;
  }

  public invalidate(): void {
    this.invalidationVersion += 1;
    this.overviewCache.clear();
    this.dimensionsCache = undefined;
  }

  private pruneExpiredOverviews(now: number): void {
    for (const [key, cached] of this.overviewCache) {
      if (cached.expiresAt <= now) this.overviewCache.delete(key);
    }
  }

  private evictOverviewOverflow(): void {
    while (this.overviewCache.size > this.maxEntries) {
      const oldestKey = this.overviewCache.keys().next().value as string | undefined;
      if (oldestKey === undefined) return;
      this.overviewCache.delete(oldestKey);
    }
  }
}
