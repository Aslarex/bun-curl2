/** Determine if a string or object is a valid JSON structure (object or array). */
export declare function hasJsonStructure(i: string | object): boolean;
/** Determine Content-Type based on body content. */
export declare function determineContentType(body: string): string;
export declare function md5(str: string): string;
export declare function isValidIPv4(ip: string): boolean;
export declare function containsAlphabet(str: string): boolean;
/**
 * Compare two version strings (e.g. "1.2.3" vs "1.4"):
 * - returns 1 if v1 > v2
 * - returns -1 if v1 < v2
 * - returns 0 if they’re equal
 */
export declare function compareVersions(v1: string, v2: string): number;
