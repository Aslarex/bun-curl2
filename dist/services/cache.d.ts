type Options = {
    maxItems?: number;
    noInterval?: boolean;
    cleanupIntervalMs?: number;
};
export default class TTLCache<T = any> {
    private options?;
    private data;
    private cleanupHandle;
    constructor(options?: Options | undefined);
    /**
     * Stores a value with the given TTL (in milliseconds).
     */
    set(key: string, value: T, ttlMs: number): void;
    /**
     * Returns the value if it exists and is not expired; otherwise returns null.
     */
    get(key: string): T | null;
    /**
     * Checks whether the key exists and is not expired.
     */
    has(key: string): boolean;
    /**
     * Deletes the key from the cache.
     */
    delete(key: string): boolean;
    /**
     * Clears the entire cache.
     */
    clear(): void;
    /**
     * Stops the cleanup interval (if running) and clears the cache entries.
     */
    end(): void;
    /**
     * Iterates over all entries and removes expired ones.
     */
    private cleanup;
}
export {};
