/**
 * JavaScript lets anything be thrown, so every catch site has to decide what to
 * do with a non-`Error`. Doing that inline in a dozen places left a dead branch
 * in each of them; this is the one place that handles it.
 */

/** The human-readable message of a thrown value. */
export function errorMessage(value: unknown): string {
    return value instanceof Error ? value.message : String(value);
}
