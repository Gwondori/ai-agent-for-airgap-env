/**
 * Domain data types for installing the remote extension. Does not depend on the vscode API.
 */

/** Remote extension info bundled in the local extension package. Written by the packaging script (scripts/bundle.mjs). */
export interface BundledRemote {
    version: string;
    /** Extension ID (`<publisher>.<name>`). Used to call the per-extension-ID status command. */
    id: string;
}
